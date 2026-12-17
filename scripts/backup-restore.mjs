import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const DEFAULT_PG_DATA = resolve(process.cwd(), '.pgdata');
const EXISTING_CLUSTER_VERSION = existsSync(resolve(DEFAULT_PG_DATA, 'PG_VERSION'))
	? readFileSync(resolve(DEFAULT_PG_DATA, 'PG_VERSION'), 'utf8').trim()
	: null;

function resolvePgBinPath(toolName) {
	const exeSuffix = process.platform === 'win32' ? '.exe' : '';
	if (process.env.LOCAL_PG_BIN) {
		return resolve(process.env.LOCAL_PG_BIN, `${toolName}${exeSuffix}`);
	}

	if (process.platform === 'win32') {
		const pgRoot = 'C:\\Program Files\\PostgreSQL';
		if (existsSync(pgRoot)) {
			const versions = readdirSync(pgRoot, { withFileTypes: true })
				.filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
				.map((d) => d.name)
				.filter((ver) => existsSync(resolve(pgRoot, ver, 'bin', `${toolName}.exe`)))
				.sort((a, b) => Number(b) - Number(a));

			if (EXISTING_CLUSTER_VERSION && versions.includes(EXISTING_CLUSTER_VERSION)) {
				return resolve(pgRoot, EXISTING_CLUSTER_VERSION, 'bin', `${toolName}.exe`);
			}
			if (versions.length > 0) {
				return resolve(pgRoot, versions[0], 'bin', `${toolName}.exe`);
			}
		}
	}

	return `${toolName}${exeSuffix}`;
}

export function parsePostgresUrl(rawUrl) {
	if (!rawUrl || typeof rawUrl !== 'string') {
		throw new Error('URL koneksi PostgreSQL (DATABASE_URL) wajib disediakan.');
	}
	const u = new URL(rawUrl);
	if (u.protocol !== 'postgresql:' && u.protocol !== 'postgres:') {
		throw new Error(`Protokol DATABASE_URL tidak didukung: ${u.protocol}`);
	}
	const database = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
	if (!database || !/^[a-zA-Z0-9_-]+$/.test(database)) {
		throw new Error(`Nama database pada DATABASE_URL tidak valid: "${database}"`);
	}
	return {
		host: u.hostname || '127.0.0.1',
		port: u.port || '5432',
		user: decodeURIComponent(u.username || 'postgres'),
		password: decodeURIComponent(u.password || ''),
		database
	};
}

function sha256Buffer(buf) {
	return createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
	return sha256Buffer(readFileSync(filePath));
}

function listFilesRecursivelySorted(rootDir) {
	if (!existsSync(rootDir)) {
		return [];
	}
	const collected = [];
	function walk(currentDir) {
		const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0
		);
		for (const entry of entries) {
			const full = join(currentDir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile()) {
				const relPosix = relative(rootDir, full).replace(/\\/g, '/');
				collected.push({ fullPath: full, relativePath: relPosix });
			}
		}
	}
	walk(rootDir);
	return collected.sort((a, b) =>
		a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0
	);
}

function writeAsciiField(buf, offset, maxLen, str) {
	const bytes = Buffer.from(str, 'utf8');
	if (bytes.length > maxLen) {
		throw new Error(`Field header TAR melebihi batas ${maxLen} byte: "${str}"`);
	}
	bytes.copy(buf, offset);
}

function writeOctalField(buf, offset, width, num) {
	const digitsWidth = width - 1;
	const octalStr = Math.max(0, Math.floor(num)).toString(8).padStart(digitsWidth, '0');
	if (octalStr.length > digitsWidth) {
		throw new Error(`Nilai numerik TAR (${num}) melebihi lebar oktal ${digitsWidth}.`);
	}
	Buffer.from(octalStr, 'ascii').copy(buf, offset);
	buf[offset + digitsWidth] = 0;
}

function createUstarHeader(relPosixPath, sizeBytes, mtimeSec) {
	const header = Buffer.alloc(512, 0);

	let namePart = relPosixPath;
	let prefixPart = '';
	if (Buffer.byteLength(relPosixPath, 'utf8') > 100) {
		const slashIdx = relPosixPath.lastIndexOf('/');
		if (slashIdx <= 0) {
			throw new Error(
				`Nama berkas terlalu panjang untuk format USTAR (>100 byte): ${relPosixPath}`
			);
		}
		prefixPart = relPosixPath.slice(0, slashIdx);
		namePart = relPosixPath.slice(slashIdx + 1);
		if (Buffer.byteLength(prefixPart, 'utf8') > 155 || Buffer.byteLength(namePart, 'utf8') > 100) {
			throw new Error(`Path berkas melebihi batas USTAR 255 byte: ${relPosixPath}`);
		}
	}

	writeAsciiField(header, 0, 100, namePart);
	writeOctalField(header, 100, 8, 0o644);
	writeOctalField(header, 108, 8, 0);
	writeOctalField(header, 116, 8, 0);
	writeOctalField(header, 124, 12, sizeBytes);
	writeOctalField(header, 136, 12, mtimeSec);

	// Isi field checksum (148..156) dengan spasi ASCII (0x20) sebelum menjumlahkan seluruh byte header
	header.fill(0x20, 148, 156);
	header[156] = '0'.charCodeAt(0); // berkas reguler
	writeAsciiField(header, 257, 6, 'ustar\0');
	writeAsciiField(header, 263, 2, '00');
	if (prefixPart) {
		writeAsciiField(header, 345, 155, prefixPart);
	}

	let sum = 0;
	for (let i = 0; i < 512; i++) {
		sum += header[i];
	}
	const chkOctal = sum.toString(8).padStart(6, '0');
	Buffer.from(chkOctal, 'ascii').copy(header, 148);
	header[154] = 0;
	header[155] = 0x20;

	return header;
}

function readNullTerminatedUtf8(buf, start, length) {
	const slice = buf.subarray(start, start + length);
	const nulIdx = slice.indexOf(0);
	const trimmed = nulIdx >= 0 ? slice.subarray(0, nulIdx) : slice;
	return trimmed.toString('utf8');
}

function packDirectoryToTarGz(sourceDir, outTarGzPath) {
	const files = listFilesRecursivelySorted(sourceDir);
	const tarBlocks = [];
	const manifestFiles = [];

	for (const item of files) {
		const content = readFileSync(item.fullPath);
		const st = statSync(item.fullPath);
		const mtimeSec = Math.floor(st.mtimeMs / 1000);
		const header = createUstarHeader(item.relativePath, content.byteLength, mtimeSec);
		tarBlocks.push(header);
		tarBlocks.push(content);

		const remainder = content.byteLength % 512;
		if (remainder > 0) {
			tarBlocks.push(Buffer.alloc(512 - remainder, 0));
		}

		manifestFiles.push({
			relativePath: item.relativePath,
			sizeBytes: content.byteLength,
			sha256: sha256Buffer(content)
		});
	}

	// Akhiri arsip TAR dengan dua blok nol 512-byte sesuai standar POSIX
	tarBlocks.push(Buffer.alloc(1024, 0));
	const tarBuffer = Buffer.concat(tarBlocks);
	const gzBuffer = gzipSync(tarBuffer, { level: 6 });

	mkdirSync(dirname(outTarGzPath), { recursive: true });
	writeFileSync(outTarGzPath, gzBuffer);

	return {
		sizeBytes: gzBuffer.byteLength,
		sha256: sha256Buffer(gzBuffer),
		fileCount: manifestFiles.length,
		files: manifestFiles
	};
}

function extractTarGzToDirectory(tarGzPath, targetDir) {
	const gzBuffer = readFileSync(tarGzPath);
	const tarBuffer = gunzipSync(gzBuffer);
	if (tarBuffer.byteLength % 512 !== 0) {
		throw new Error('Arsip TAR tidak valid (ukuran tidak kelipatan 512 byte).');
	}

	const resolvedTargetRoot = resolve(targetDir);
	mkdirSync(resolvedTargetRoot, { recursive: true });

	let offset = 0;
	const extractedPaths = [];

	while (offset + 512 <= tarBuffer.byteLength) {
		const header = tarBuffer.subarray(offset, offset + 512);
		offset += 512;

		let allZero = true;
		for (let i = 0; i < 512; i++) {
			if (header[i] !== 0) {
				allZero = false;
				break;
			}
		}
		if (allZero) {
			break;
		}

		// Verifikasi checksum header TAR
		const storedChecksumStr = readNullTerminatedUtf8(header, 148, 8).trim();
		const storedChecksum = parseInt(storedChecksumStr, 8);
		let expectedSum = 0;
		for (let i = 0; i < 512; i++) {
			expectedSum += i >= 148 && i < 156 ? 0x20 : header[i];
		}
		if (Number.isNaN(storedChecksum) || storedChecksum !== expectedSum) {
			throw new Error('Header arsip evidence.tar.gz rusak (checksum header TAR tidak cocok).');
		}

		const namePart = readNullTerminatedUtf8(header, 0, 100);
		const prefixPart = readNullTerminatedUtf8(header, 345, 155);
		const relPath = prefixPart ? `${prefixPart}/${namePart}` : namePart;
		const sizeOctal = readNullTerminatedUtf8(header, 124, 12).trim();
		const sizeBytes = sizeOctal ? parseInt(sizeOctal, 8) : 0;
		const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);

		if (!relPath || relPath.startsWith('/') || relPath.includes('..') || relPath.includes('\\')) {
			throw new Error(`Path berbahaya terdeteksi di dalam arsip TAR: "${relPath}"`);
		}

		const destFullPath = resolve(resolvedTargetRoot, relPath);
		if (!destFullPath.startsWith(resolvedTargetRoot)) {
			throw new Error(`Pelanggaran batas direktori saat ekstraksi TAR: "${relPath}"`);
		}

		if (offset + sizeBytes > tarBuffer.byteLength) {
			throw new Error(`Arsip TAR terpotong pada entri "${relPath}".`);
		}

		if (typeFlag === '0') {
			const fileContent = tarBuffer.subarray(offset, offset + sizeBytes);
			mkdirSync(dirname(destFullPath), { recursive: true });
			writeFileSync(destFullPath, fileContent);
			extractedPaths.push(relPath);
		}

		const paddedSize = Math.ceil(sizeBytes / 512) * 512;
		offset += paddedSize;
	}

	return extractedPaths;
}

function runPgDump({ dbUrl, outDumpPath, useDocker = false, dockerService = 'db' }) {
	const conn = parsePostgresUrl(dbUrl);
	mkdirSync(dirname(outDumpPath), { recursive: true });

	if (useDocker) {
		const res = spawnSync(
			'docker',
			[
				'compose',
				'exec',
				'-T',
				dockerService,
				'pg_dump',
				'-U',
				conn.user,
				'-d',
				conn.database,
				'-Fc',
				'--no-owner',
				'--no-acl'
			],
			{ maxBuffer: 512 * 1024 * 1024 }
		);
		if (res.status !== 0) {
			throw new Error(
				`pg_dump (docker) gagal dengan status ${res.status}: ${(res.stderr || '').toString('utf8')}`
			);
		}
		writeFileSync(outDumpPath, res.stdout);
		return;
	}

	const pgDumpBin = resolvePgBinPath('pg_dump');
	execFileSync(
		pgDumpBin,
		[
			'-h',
			conn.host,
			'-p',
			conn.port,
			'-U',
			conn.user,
			'-d',
			conn.database,
			'-Fc',
			'--no-owner',
			'--no-acl',
			'-f',
			outDumpPath
		],
		{
			stdio: 'pipe',
			env: {
				...process.env,
				PGPASSWORD: conn.password,
				PGCLIENTENCODING: 'UTF8'
			}
		}
	);
}

function ensurePostgresDatabaseExists({ targetDbUrl, useDocker = false, dockerService = 'db' }) {
	const conn = parsePostgresUrl(targetDbUrl);
	const checkSql = `SELECT 1 FROM pg_database WHERE datname = '${conn.database}';`;

	if (useDocker) {
		const checkOut = execFileSync(
			'docker',
			[
				'compose',
				'exec',
				'-T',
				dockerService,
				'psql',
				'-U',
				conn.user,
				'-d',
				'postgres',
				'-tc',
				checkSql
			],
			{ encoding: 'utf8' }
		);
		if (!checkOut.includes('1')) {
			execFileSync(
				'docker',
				[
					'compose',
					'exec',
					'-T',
					dockerService,
					'psql',
					'-U',
					conn.user,
					'-d',
					'postgres',
					'-c',
					`CREATE DATABASE "${conn.database}";`
				],
				{ stdio: 'pipe' }
			);
		}
		return;
	}

	const psqlBin = resolvePgBinPath('psql');
	const pgEnv = {
		...process.env,
		PGPASSWORD: conn.password,
		PGCLIENTENCODING: 'UTF8'
	};
	const checkOut = execFileSync(
		psqlBin,
		['-h', conn.host, '-p', conn.port, '-U', conn.user, '-d', 'postgres', '-tc', checkSql],
		{ encoding: 'utf8', env: pgEnv }
	);
	if (!checkOut.includes('1')) {
		execFileSync(
			psqlBin,
			[
				'-h',
				conn.host,
				'-p',
				conn.port,
				'-U',
				conn.user,
				'-d',
				'postgres',
				'-c',
				`CREATE DATABASE "${conn.database}";`
			],
			{ stdio: 'pipe', env: pgEnv }
		);
	}
}

function runPgRestore({ targetDbUrl, dumpPath, useDocker = false, dockerService = 'db' }) {
	const conn = parsePostgresUrl(targetDbUrl);

	if (useDocker) {
		const dumpBytes = readFileSync(dumpPath);
		const res = spawnSync(
			'docker',
			[
				'compose',
				'exec',
				'-T',
				dockerService,
				'pg_restore',
				'-U',
				conn.user,
				'-d',
				conn.database,
				'--clean',
				'--if-exists',
				'--no-owner',
				'--no-acl',
				'--exit-on-error'
			],
			{ input: dumpBytes, maxBuffer: 64 * 1024 * 1024 }
		);
		if (res.status !== 0) {
			throw new Error(
				`pg_restore (docker) gagal dengan status ${res.status}: ${(res.stderr || '').toString('utf8')}`
			);
		}
		return;
	}

	const pgRestoreBin = resolvePgBinPath('pg_restore');
	execFileSync(
		pgRestoreBin,
		[
			'-h',
			conn.host,
			'-p',
			conn.port,
			'-U',
			conn.user,
			'-d',
			conn.database,
			'--clean',
			'--if-exists',
			'--no-owner',
			'--no-acl',
			'--exit-on-error',
			dumpPath
		],
		{
			stdio: 'pipe',
			env: {
				...process.env,
				PGPASSWORD: conn.password,
				PGCLIENTENCODING: 'UTF8'
			}
		}
	);
}

export async function createItamBackup(options = {}) {
	const dbUrl = options.dbUrl || process.env.DATABASE_URL;
	const evidenceDir = resolve(
		options.evidenceDir || resolve(process.cwd(), '.storage', 'evidence')
	);
	const timestampSlug = new Date().toISOString().replace(/[:.]/g, '-');
	const outDir = resolve(
		options.outDir || resolve(process.cwd(), '.backups', `itam-backup-${timestampSlug}`)
	);
	const useDocker = Boolean(options.useDocker);
	const dockerService = options.dockerService || 'db';

	mkdirSync(outDir, { recursive: true });

	const dumpPath = join(outDir, 'db.dump');
	const tarGzPath = join(outDir, 'evidence.tar.gz');
	const manifestPath = join(outDir, 'manifest.json');
	const sumsPath = join(outDir, 'SHA256SUMS');

	runPgDump({ dbUrl, outDumpPath: dumpPath, useDocker, dockerService });
	const dumpStat = statSync(dumpPath);
	const dumpSha256 = sha256File(dumpPath);

	const evidenceInfo = packDirectoryToTarGz(evidenceDir, tarGzPath);

	const conn = parsePostgresUrl(dbUrl);
	const manifest = {
		formatVersion: 1,
		app: 'ITAM',
		createdAt: new Date().toISOString(),
		sourceDatabaseName: conn.database,
		database: {
			file: 'db.dump',
			sizeBytes: dumpStat.size,
			sha256: dumpSha256
		},
		evidence: {
			file: 'evidence.tar.gz',
			sizeBytes: evidenceInfo.sizeBytes,
			sha256: evidenceInfo.sha256,
			fileCount: evidenceInfo.fileCount,
			files: evidenceInfo.files
		}
	};

	writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
	const sha256SumsContent = `${dumpSha256}  db.dump\n${evidenceInfo.sha256}  evidence.tar.gz\n`;
	writeFileSync(sumsPath, sha256SumsContent, 'utf8');

	return {
		bundleDir: outDir,
		dumpPath,
		tarGzPath,
		manifestPath,
		sumsPath,
		manifest
	};
}

export async function verifyItamBackupBundle(bundleDirInput) {
	const bundleDir = resolve(bundleDirInput);
	const manifestPath = join(bundleDir, 'manifest.json');
	const sumsPath = join(bundleDir, 'SHA256SUMS');
	const dumpPath = join(bundleDir, 'db.dump');
	const tarGzPath = join(bundleDir, 'evidence.tar.gz');

	for (const reqFile of [manifestPath, sumsPath, dumpPath, tarGzPath]) {
		if (!existsSync(reqFile)) {
			throw new Error(`Bundle backup tidak lengkap, berkas tidak ditemukan: ${reqFile}`);
		}
	}

	const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
	if (manifest.formatVersion !== 1 || !manifest.database?.sha256 || !manifest.evidence?.sha256) {
		throw new Error('Format manifest.json pada bundle backup tidak valid.');
	}

	const actualDumpSize = statSync(dumpPath).size;
	const actualDumpSha = sha256File(dumpPath);
	if (
		actualDumpSha !== manifest.database.sha256 ||
		actualDumpSize !== manifest.database.sizeBytes
	) {
		throw new Error(
			`Verifikasi checksum SHA-256 gagal pada db.dump (diharapkan ${manifest.database.sha256}, aktual ${actualDumpSha}).`
		);
	}

	const actualTarSize = statSync(tarGzPath).size;
	const actualTarSha = sha256File(tarGzPath);
	if (actualTarSha !== manifest.evidence.sha256 || actualTarSize !== manifest.evidence.sizeBytes) {
		throw new Error(
			`Verifikasi checksum SHA-256 gagal pada evidence.tar.gz (diharapkan ${manifest.evidence.sha256}, aktual ${actualTarSha}).`
		);
	}

	const sumsLines = readFileSync(sumsPath, 'utf8')
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const expectedSums = [
		`${manifest.database.sha256}  db.dump`,
		`${manifest.evidence.sha256}  evidence.tar.gz`
	];
	for (const exp of expectedSums) {
		if (!sumsLines.includes(exp)) {
			throw new Error(`Isi SHA256SUMS tidak sinkron dengan manifest.json (${exp}).`);
		}
	}

	return {
		ok: true,
		bundleDir,
		manifest
	};
}

export async function restoreItamBackup(options = {}) {
	if (!options.confirmOverwrite) {
		throw new Error(
			'Restore dibatalkan: wajib menyertakan confirmOverwrite: true (atau flag --confirm-overwrite) untuk mencegah penimpaan database tanpa sengaja.'
		);
	}
	if (!options.bundleDir) {
		throw new Error('Lokasi folder bundle backup (bundleDir / --bundle) wajib diisi.');
	}

	// 1. Verifikasi ketat checksum SHA-256 SEBELUM menyentuh database atau folder foto target
	const verified = await verifyItamBackupBundle(options.bundleDir);
	const targetDbUrl = options.targetDbUrl || process.env.DATABASE_URL;
	const targetEvidenceDir = resolve(
		options.targetEvidenceDir || resolve(process.cwd(), '.storage', 'evidence')
	);
	const useDocker = Boolean(options.useDocker);
	const dockerService = options.dockerService || 'db';

	// 2. Buat database target terlebih dahulu bila diminta (mis. restore ke lingkungan uji terpisah)
	if (options.createTargetDb) {
		ensurePostgresDatabaseExists({ targetDbUrl, useDocker, dockerService });
	}

	// 3. Jalankan pg_restore ke database target
	const dumpPath = join(verified.bundleDir, 'db.dump');
	runPgRestore({ targetDbUrl, dumpPath, useDocker, dockerService });

	// 4. Ekstrak berkas foto bukti & verifikasi checksum tiap berkas terhadap manifest
	const tarGzPath = join(verified.bundleDir, 'evidence.tar.gz');
	extractTarGzToDirectory(tarGzPath, targetEvidenceDir);

	for (const fileEntry of verified.manifest.evidence.files || []) {
		const restoredFilePath = resolve(targetEvidenceDir, fileEntry.relativePath);
		if (!existsSync(restoredFilePath)) {
			throw new Error(`Berkas foto gagal diekstrak saat restore: ${fileEntry.relativePath}`);
		}
		const restoredSha = sha256File(restoredFilePath);
		if (restoredSha !== fileEntry.sha256) {
			throw new Error(
				`Checksum berkas foto hasil ekstraksi tidak cocok pada ${fileEntry.relativePath}.`
			);
		}
	}

	return {
		ok: true,
		restoredDatabase: parsePostgresUrl(targetDbUrl).database,
		restoredEvidenceFiles: verified.manifest.evidence.fileCount
	};
}

export async function dropDatabaseForVerification({
	adminDbUrl,
	dbNameToDrop,
	useDocker = false,
	dockerService = 'db'
}) {
	if (!dbNameToDrop || !/^[a-zA-Z0-9_-]+$/.test(dbNameToDrop)) {
		throw new Error(`Nama database uji untuk dihapus tidak valid: "${dbNameToDrop}"`);
	}
	if (dbNameToDrop === 'postgres' || dbNameToDrop === 'itam_dev') {
		throw new Error(`Menolak menghapus database utama "${dbNameToDrop}".`);
	}

	const conn = parsePostgresUrl(adminDbUrl);
	const terminateSql = `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbNameToDrop}' AND pid <> pg_backend_pid();`;
	const dropSql = `DROP DATABASE IF EXISTS "${dbNameToDrop}";`;

	if (useDocker) {
		execFileSync(
			'docker',
			[
				'compose',
				'exec',
				'-T',
				dockerService,
				'psql',
				'-U',
				conn.user,
				'-d',
				'postgres',
				'-c',
				terminateSql
			],
			{ stdio: 'pipe' }
		);
		execFileSync(
			'docker',
			[
				'compose',
				'exec',
				'-T',
				dockerService,
				'psql',
				'-U',
				conn.user,
				'-d',
				'postgres',
				'-c',
				dropSql
			],
			{ stdio: 'pipe' }
		);
		return;
	}

	const psqlBin = resolvePgBinPath('psql');
	const pgEnv = {
		...process.env,
		PGPASSWORD: conn.password,
		PGCLIENTENCODING: 'UTF8'
	};
	execFileSync(
		psqlBin,
		['-h', conn.host, '-p', conn.port, '-U', conn.user, '-d', 'postgres', '-c', terminateSql],
		{ stdio: 'pipe', env: pgEnv }
	);
	execFileSync(
		psqlBin,
		['-h', conn.host, '-p', conn.port, '-U', conn.user, '-d', 'postgres', '-c', dropSql],
		{ stdio: 'pipe', env: pgEnv }
	);
}

function parseCliArgs(argv) {
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--docker') {
			flags.docker = true;
		} else if (arg === '--create-db') {
			flags.createDb = true;
		} else if (arg === '--confirm-overwrite') {
			flags.confirmOverwrite = true;
		} else if (arg.startsWith('--') && i + 1 < argv.length) {
			flags[arg.slice(2)] = argv[++i];
		}
	}
	return flags;
}

async function runCli() {
	const [command, ...rest] = process.argv.slice(2);
	const flags = parseCliArgs(rest);

	if (command === 'backup') {
		const res = await createItamBackup({
			dbUrl: flags['db-url'] || process.env.DATABASE_URL,
			evidenceDir: flags['evidence-dir'],
			outDir: flags.out,
			useDocker: Boolean(flags.docker),
			dockerService: flags['docker-service'] || 'db'
		});
		console.log(`[ITAM Backup] Berhasil disimpan di: ${res.bundleDir}`);
		console.log(
			`  - Database dump : db.dump (${res.manifest.database.sizeBytes} byte, SHA-256: ${res.manifest.database.sha256})`
		);
		console.log(
			`  - Foto bukti    : evidence.tar.gz (${res.manifest.evidence.fileCount} berkas, SHA-256: ${res.manifest.evidence.sha256})`
		);
		return;
	}

	if (command === 'verify') {
		if (!flags.bundle) {
			throw new Error('Gunakan: node scripts/backup-restore.mjs verify --bundle <folder-backup>');
		}
		const res = await verifyItamBackupBundle(flags.bundle);
		console.log(
			`[ITAM Backup Verify] OK — Checksum SHA-256 cocok (${res.manifest.evidence.fileCount} berkas foto, dibuat ${res.manifest.createdAt}).`
		);
		return;
	}

	if (command === 'restore') {
		if (!flags.bundle) {
			throw new Error(
				'Gunakan: node scripts/backup-restore.mjs restore --bundle <folder-backup> [--target-db-url <url>] [--evidence-dir <dir>] [--create-db] --confirm-overwrite'
			);
		}
		const res = await restoreItamBackup({
			bundleDir: flags.bundle,
			targetDbUrl: flags['target-db-url'] || process.env.DATABASE_URL,
			targetEvidenceDir: flags['evidence-dir'],
			createTargetDb: Boolean(flags.createDb),
			confirmOverwrite: Boolean(flags.confirmOverwrite),
			useDocker: Boolean(flags.docker),
			dockerService: flags['docker-service'] || 'db'
		});
		console.log(
			`[ITAM Restore] Berhasil memulihkan database "${res.restoredDatabase}" dan ${res.restoredEvidenceFiles} berkas foto bukti.`
		);
		return;
	}

	console.log(`Penggunaan skrip Backup & Restore ITAM:
  node scripts/backup-restore.mjs backup [--out <folder>] [--db-url <url>] [--evidence-dir <folder>] [--docker]
  node scripts/backup-restore.mjs verify --bundle <folder-backup>
  node scripts/backup-restore.mjs restore --bundle <folder-backup> [--target-db-url <url>] [--evidence-dir <folder>] [--create-db] --confirm-overwrite [--docker]`);
	if (command) {
		process.exitCode = 1;
	}
}

const isMainModule =
	Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
	runCli().catch((err) => {
		console.error('[ITAM Backup/Restore Error]', err instanceof Error ? err.message : err);
		process.exit(1);
	});
}
