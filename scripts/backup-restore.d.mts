export interface ItamBackupEvidenceFileEntry {
	relativePath: string;
	sizeBytes: number;
	sha256: string;
}

export interface ItamBackupManifest {
	formatVersion: number;
	app: string;
	createdAt: string;
	sourceDatabaseName: string;
	database: {
		file: string;
		sizeBytes: number;
		sha256: string;
	};
	evidence: {
		file: string;
		sizeBytes: number;
		sha256: string;
		fileCount: number;
		files: ItamBackupEvidenceFileEntry[];
	};
}

export function parsePostgresUrl(rawUrl: string): {
	host: string;
	port: string;
	user: string;
	password: string;
	database: string;
};

export function createItamBackup(options?: {
	dbUrl?: string;
	evidenceDir?: string;
	outDir?: string;
	useDocker?: boolean;
	dockerService?: string;
}): Promise<{
	bundleDir: string;
	dumpPath: string;
	tarGzPath: string;
	manifestPath: string;
	sumsPath: string;
	manifest: ItamBackupManifest;
}>;

export function verifyItamBackupBundle(bundleDirInput: string): Promise<{
	ok: true;
	bundleDir: string;
	manifest: ItamBackupManifest;
}>;

export function restoreItamBackup(options: {
	bundleDir: string;
	targetDbUrl?: string;
	targetEvidenceDir?: string;
	createTargetDb?: boolean;
	confirmOverwrite: boolean;
	useDocker?: boolean;
	dockerService?: string;
}): Promise<{
	ok: true;
	restoredDatabase: string;
	restoredEvidenceFiles: number;
}>;

export function dropDatabaseForVerification(options: {
	adminDbUrl: string;
	dbNameToDrop: string;
	useDocker?: boolean;
	dockerService?: string;
}): Promise<void>;
