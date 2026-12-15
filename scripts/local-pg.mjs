import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const DEFAULT_PG_DATA = resolve(process.cwd(), '.pgdata');
const EXISTING_CLUSTER_VERSION = existsSync(resolve(DEFAULT_PG_DATA, 'PG_VERSION'))
	? readFileSync(resolve(DEFAULT_PG_DATA, 'PG_VERSION'), 'utf8').trim()
	: null;

function resolvePgInstall() {
	if (process.env.LOCAL_PG_BIN) {
		const out = execFileSync(resolve(process.env.LOCAL_PG_BIN, 'postgres.exe'), ['--version'], {
			encoding: 'utf8'
		});
		const major = out.match(/PostgreSQL\)\s+(\d+)/i)?.[1] || 'unknown';
		return { binDir: process.env.LOCAL_PG_BIN, major };
	}

	const pgRoot = 'C:\\Program Files\\PostgreSQL';
	if (existsSync(pgRoot)) {
		const versions = readdirSync(pgRoot, { withFileTypes: true })
			.filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
			.map((d) => d.name)
			.filter((ver) => existsSync(resolve(pgRoot, ver, 'bin', 'pg_ctl.exe')))
			.sort((a, b) => Number(b) - Number(a));

		if (EXISTING_CLUSTER_VERSION && versions.includes(EXISTING_CLUSTER_VERSION)) {
			return {
				binDir: resolve(pgRoot, EXISTING_CLUSTER_VERSION, 'bin'),
				major: EXISTING_CLUSTER_VERSION
			};
		}
		if (versions.length > 0) {
			return { binDir: resolve(pgRoot, versions[0], 'bin'), major: versions[0] };
		}
	}

	return { binDir: 'C:\\Program Files\\PostgreSQL\\18\\bin', major: '18' };
}

const { binDir: PG_BIN, major: PG_MAJOR } = resolvePgInstall();
const PG_DATA = process.env.LOCAL_PG_DATA
	? resolve(process.cwd(), process.env.LOCAL_PG_DATA)
	: EXISTING_CLUSTER_VERSION && EXISTING_CLUSTER_VERSION !== PG_MAJOR
		? resolve(process.cwd(), `.pgdata-${PG_MAJOR}`)
		: DEFAULT_PG_DATA;
const PG_LOG = resolve(PG_DATA, 'postgres.log');
const PG_PID = resolve(PG_DATA, 'postmaster.pid');
const PG_PORT = process.env.LOCAL_PG_PORT || '5433';
const PG_DB = process.env.POSTGRES_DB || 'itam_dev';

function runPg(binName, args, stdio = 'inherit') {
	const binPath = resolve(PG_BIN, `${binName}.exe`);
	return execFileSync(binPath, args, {
		stdio,
		env: { ...process.env, PGCLIENTENCODING: 'UTF8' }
	});
}

function isReachable() {
	try {
		execFileSync(
			resolve(PG_BIN, 'psql.exe'),
			['-h', '127.0.0.1', '-p', PG_PORT, '-U', 'postgres', '-d', 'postgres', '-c', 'SELECT 1;'],
			{ stdio: 'ignore' }
		);
		return true;
	} catch {
		return false;
	}
}

function initCluster() {
	if (!existsSync(resolve(PG_DATA, 'PG_VERSION'))) {
		mkdirSync(PG_DATA, { recursive: true });
		console.log(`Initializing local PostgreSQL cluster in ${PG_DATA}...`);
		runPg('initdb', ['-D', PG_DATA, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-locale']);
	}
}

function startCluster() {
	initCluster();
	if (isReachable()) {
		console.log(`Local PostgreSQL cluster already reachable on port ${PG_PORT}.`);
	} else {
		if (existsSync(PG_PID)) {
			try {
				runPg('pg_ctl', ['-D', PG_DATA, 'stop', '-m', 'immediate'], 'ignore');
			} catch {
				// ignore
			}
			if (existsSync(PG_PID)) {
				rmSync(PG_PID, { force: true });
			}
		}
		console.log(`Starting local PostgreSQL cluster on port ${PG_PORT}...`);
		runPg('pg_ctl', ['-D', PG_DATA, '-l', PG_LOG, '-o', `-p ${PG_PORT}`, 'start']);
	}

	const dbCheck = execFileSync(
		resolve(PG_BIN, 'psql.exe'),
		[
			'-h',
			'127.0.0.1',
			'-p',
			PG_PORT,
			'-U',
			'postgres',
			'-d',
			'postgres',
			'-tc',
			`SELECT 1 FROM pg_database WHERE datname = '${PG_DB}'`
		],
		{ encoding: 'utf8' }
	);

	if (!dbCheck.includes('1')) {
		runPg('psql', [
			'-h',
			'127.0.0.1',
			'-p',
			PG_PORT,
			'-U',
			'postgres',
			'-d',
			'postgres',
			'-c',
			`CREATE DATABASE "${PG_DB}";`
		]);
		const prismaCli = resolve(process.cwd(), 'node_modules/prisma/build/index.js');
		if (existsSync(prismaCli)) {
			console.log(`Applying Prisma migrations to fresh database "${PG_DB}"...`);
			execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
				stdio: 'inherit',
				env: {
					...process.env,
					DATABASE_URL:
						process.env.DATABASE_URL ||
						`postgresql://postgres:postgres@127.0.0.1:${PG_PORT}/${PG_DB}?schema=public`
				}
			});
		}
	}
}

function stopCluster() {
	if (!existsSync(resolve(PG_DATA, 'PG_VERSION'))) return;
	try {
		runPg('pg_ctl', ['-D', PG_DATA, 'stop', '-m', 'fast']);
	} catch {
		// already stopped
	}
}

function statusCluster() {
	if (!isReachable()) {
		console.log('Local PostgreSQL cluster is NOT running.');
		process.exit(1);
	}
	console.log(`Local PostgreSQL cluster is running on port ${PG_PORT}.`);
}

const cmd = process.argv[2] || 'status';
if (cmd === 'init') initCluster();
else if (cmd === 'start') startCluster();
else if (cmd === 'stop') stopCluster();
else statusCluster();
