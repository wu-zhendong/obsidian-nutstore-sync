import type { NutstoreSettings } from '~/settings'

export type StorageProvider = 'nutstore' | 's3'

export interface S3StorageSettings {
	endpoint: string
	region: string
	bucket: string
	accessKeyId: string
	secretAccessKey: string
	prefix: string
	forcePathStyle: boolean
}

export type S3ClientConfig = S3StorageSettings

export const DEFAULT_S3_SETTINGS: S3StorageSettings = {
	endpoint: '',
	region: 'us-east-1',
	bucket: '',
	accessKeyId: '',
	secretAccessKey: '',
	prefix: '',
	forcePathStyle: false,
}

export function normalizeStorageProvider(value: unknown): StorageProvider {
	return value === 's3' ? 's3' : 'nutstore'
}

export function normalizeS3Settings(value: unknown): S3StorageSettings {
	const stored =
		value && typeof value === 'object'
			? (value as Partial<S3StorageSettings>)
			: {}
	return {
		endpoint: typeof stored.endpoint === 'string' ? stored.endpoint : '',
		region:
			typeof stored.region === 'string' && stored.region.trim()
				? stored.region
				: DEFAULT_S3_SETTINGS.region,
		bucket: typeof stored.bucket === 'string' ? stored.bucket : '',
		accessKeyId:
			typeof stored.accessKeyId === 'string' ? stored.accessKeyId : '',
		secretAccessKey:
			typeof stored.secretAccessKey === 'string' ? stored.secretAccessKey : '',
		prefix: typeof stored.prefix === 'string' ? stored.prefix : '',
		forcePathStyle: stored.forcePathStyle === true,
	}
}

export function isS3Storage(
	settings: Pick<NutstoreSettings, 'storageProvider'>,
): boolean {
	return settings.storageProvider === 's3'
}

export function isS3Configured(
	s3: S3StorageSettings | undefined,
): boolean {
	if (!s3) return false
	return Boolean(
		s3.endpoint.trim() &&
			s3.region.trim() &&
			s3.bucket.trim() &&
			s3.accessKeyId.trim() &&
			s3.secretAccessKey,
	)
}

/** Normalized object key prefix (always '' or ending with '/'). */
export function normalizeS3Prefix(prefix: string): string {
	const normalized = prefix
		.trim()
		.replace(/\\/g, '/')
		.replace(/^\/+/, '')
		.replace(/\/{2,}/g, '/')
	if (!normalized) {
		return ''
	}
	return normalized.endsWith('/') ? normalized : `${normalized}/`
}

export function getS3ClientConfig(
	settings: Pick<NutstoreSettings, 's3'>,
): S3ClientConfig {
	return {
		endpoint: settings.s3.endpoint.trim(),
		region: settings.s3.region.trim(),
		bucket: settings.s3.bucket.trim(),
		accessKeyId: settings.s3.accessKeyId.trim(),
		secretAccessKey: settings.s3.secretAccessKey,
		prefix: normalizeS3Prefix(settings.s3.prefix),
		forcePathStyle: settings.s3.forcePathStyle === true,
	}
}

/** Stable, human-readable identity for a remote target (never contains secrets). */
export function getS3RemoteIdentity(
	settings: Pick<NutstoreSettings, 's3'>,
): string {
	const config = getS3ClientConfig(settings)
	let endpoint: string
	try {
		const url = new URL(config.endpoint)
		url.username = ''
		url.password = ''
		url.search = ''
		url.hash = ''
		const path = url.pathname.replace(/\/+$/, '')
		endpoint = `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${path}`
	} catch {
		endpoint = config.endpoint.replace(/\/+$/, '').toLowerCase()
	}
	return `s3|${endpoint}|${config.bucket}|${config.prefix}`
}
