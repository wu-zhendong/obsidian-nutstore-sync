import type { RequestUrlResponse } from 'obsidian'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import requestUrl from '~/utils/request-url'
import type { S3ClientConfig } from './s3-config'
import { S3RequestError } from './s3-errors'
import { createS3WebDAVClient, listS3Directory } from './s3-webdav-client'

vi.mock('~/utils/request-url', () => ({ default: vi.fn() }))
vi.mock('~/utils/sleep', () => ({ default: vi.fn(async () => {}) }))

const config: S3ClientConfig = {
	endpoint: 'https://s3.example.com',
	region: 'us-east-1',
	bucket: 'vault-bucket',
	accessKeyId: 'AKID',
	secretAccessKey: 'SECRET',
	prefix: 'obsidian',
	forcePathStyle: false,
}

function mockRequestUrl() {
	return vi.mocked(requestUrl)
}

function textResponse(
	text: string,
	status = 200,
	headers: Record<string, string> = {},
): RequestUrlResponse {
	return {
		status,
		headers,
		text,
		arrayBuffer: new TextEncoder().encode(text).buffer,
	} as unknown as RequestUrlResponse
}

function emptyResponse(
	status: number,
	headers: Record<string, string> = {},
): RequestUrlResponse {
	return {
		status,
		headers,
		text: '',
		arrayBuffer: new ArrayBuffer(0),
	} as unknown as RequestUrlResponse
}

function binaryResponse(
	data: Uint8Array,
	status = 200,
	headers: Record<string, string> = {},
): RequestUrlResponse {
	const copy = new Uint8Array(data.byteLength)
	copy.set(data)
	return {
		status,
		headers,
		text: new TextDecoder().decode(copy),
		arrayBuffer: copy.buffer,
	} as unknown as RequestUrlResponse
}

function listXml(options: {
	keys?: Array<{
		key: string
		size?: number
		lastModified?: string
		etag?: string
	}>
	prefixes?: string[]
	truncated?: boolean
	nextToken?: string
}): string {
	const contents = (options.keys ?? [])
		.map(
			(item) =>
				`<Contents><Key>${item.key}</Key><LastModified>${item.lastModified ?? '2026-01-02T03:04:05.000Z'}</LastModified><ETag>${item.etag ?? '"etag-1"'}</ETag><Size>${item.size ?? 0}</Size></Contents>`,
		)
		.join('')
	const prefixes = (options.prefixes ?? [])
		.map((prefix) => `<CommonPrefixes><Prefix>${prefix}</Prefix></CommonPrefixes>`)
		.join('')
	return `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
<Name>vault-bucket</Name>
<IsTruncated>${options.truncated ? 'true' : 'false'}</IsTruncated>
${options.nextToken ? `<NextContinuationToken>${options.nextToken}</NextContinuationToken>` : ''}
${contents}${prefixes}
</ListBucketResult>`
}

function errorXml(code: string, message: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`
}

beforeEach(() => {
	vi.resetAllMocks()
})

describe('S3WebDAVClient URL and signing', () => {
	it('uses virtual-hosted URLs and signs requests with SigV4', async () => {
		mockRequestUrl().mockResolvedValueOnce(
			binaryResponse(new Uint8Array(), 200, {
				etag: '"abc"',
				'content-length': '0',
				'last-modified': 'Fri, 02 Jan 2026 03:04:05 GMT',
			}),
		)
		const client = createS3WebDAVClient(config)

		await expect(client.exists('/Vault/note.md')).resolves.toBe(true)

		const params = mockRequestUrl().mock.calls[0][0] as {
			url: string
			method: string
			headers: Record<string, string>
			body?: unknown
		}
		expect(params.method).toBe('HEAD')
		expect(params.url).toBe(
			'https://vault-bucket.s3.example.com/obsidian/Vault/note.md',
		)
		expect(params.body).toBeUndefined()
		expect(params.headers.authorization).toContain(
			'AWS4-HMAC-SHA256 Credential=AKID/',
		)
		expect(params.headers.authorization).toContain(
			'SignedHeaders=host;x-amz-content-sha256;x-amz-date',
		)
		expect(params.headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/)
	})

	it('supports path-style endpoints', async () => {
		mockRequestUrl().mockResolvedValueOnce(
			textResponse(listXml({ keys: [] })),
		)
		const client = createS3WebDAVClient({
			...config,
			endpoint: 'https://minio.example.com:9000',
			forcePathStyle: true,
		})

		await client.testConnection()

		const url = new URL(
			(mockRequestUrl().mock.calls[0][0] as { url: string }).url,
		)
		expect(url.host).toBe('minio.example.com:9000')
		expect(url.pathname).toBe('/vault-bucket')
		expect(url.searchParams.get('list-type')).toBe('2')
		expect(url.searchParams.get('max-keys')).toBe('1')
	})

	it('encodes object keys with unicode and spaces', async () => {
		mockRequestUrl().mockResolvedValueOnce(
			emptyResponse(200, { etag: '"put-etag"' }),
		)
		const client = createS3WebDAVClient(config)

		await expect(
			client.putFileContents('/Vault/中文 note.md', 'hello'),
		).resolves.toBe(true)

		const params = mockRequestUrl().mock.calls[0][0] as {
			url: string
			method: string
			headers: Record<string, string>
			body: ArrayBuffer
		}
		expect(params.method).toBe('PUT')
		expect(params.url).toBe(
			'https://vault-bucket.s3.example.com/obsidian/Vault/%E4%B8%AD%E6%96%87%20note.md',
		)
		expect(params.headers['content-type']).toBe('application/octet-stream')
		expect(new TextDecoder().decode(params.body)).toBe('hello')
	})
})

describe('S3WebDAVClient file operations', () => {
	it('stats a synthesized directory after HEAD misses', async () => {
		mockRequestUrl()
			.mockResolvedValueOnce(emptyResponse(404))
			.mockResolvedValueOnce(
				textResponse(listXml({ keys: [{ key: 'obsidian/Vault/dir/a.md' }] })),
			)
		const client = createS3WebDAVClient(config)

		const stat = await client.stat('/Vault/dir')

		expect(stat.type).toBe('directory')
		expect(stat.filename).toBe('/Vault/dir')
		expect(stat.basename).toBe('dir')
		const listCall = mockRequestUrl().mock.calls[1][0] as { url: string }
		expect(new URL(listCall.url).searchParams.get('prefix')).toBe(
			'obsidian/Vault/dir/',
		)
	})

	it('throws a 404 S3RequestError when stat finds nothing', async () => {
		mockRequestUrl()
			.mockResolvedValueOnce(emptyResponse(404))
			.mockResolvedValueOnce(textResponse(listXml({ keys: [] })))
		const client = createS3WebDAVClient(config)

		await expect(client.stat('/Vault/missing.md')).rejects.toMatchObject({
			name: 'S3RequestError',
			status: 404,
		})
	})

	it('downloads binary and text contents', async () => {
		const payload = new TextEncoder().encode('content')
		mockRequestUrl()
			.mockResolvedValueOnce(binaryResponse(payload))
			.mockResolvedValueOnce(binaryResponse(payload))
		const client = createS3WebDAVClient(config)

		const binary = (await client.getFileContents('/Vault/a.md', {
			format: 'binary',
		})) as ArrayBuffer
		expect(new TextDecoder().decode(binary)).toBe('content')

		const text = await client.getFileContents('/Vault/a.md', {
			format: 'text',
		})
		expect(text).toBe('content')
	})

	it('deletes every nested object when removing a folder', async () => {
		mockRequestUrl()
			.mockResolvedValueOnce(
				textResponse(
					listXml({
						keys: [
							{ key: 'obsidian/Vault/dir/' },
							{ key: 'obsidian/Vault/dir/a.md' },
							{ key: 'obsidian/Vault/dir/sub/b.md' },
						],
					}),
				),
			)
			.mockResolvedValue(emptyResponse(204))
		const client = createS3WebDAVClient(config)

		await client.deleteFile('/Vault/dir')

		const deleteUrls = mockRequestUrl()
			.mock.calls.slice(1)
			.map((call) => (call[0] as { url: string; method: string }).url)
			.map((url) => new URL(url).pathname)
		expect(deleteUrls.sort()).toEqual(
			[
				'/obsidian/Vault/dir',
				'/obsidian/Vault/dir/',
				'/obsidian/Vault/dir/a.md',
				'/obsidian/Vault/dir/sub/b.md',
			].sort(),
		)
	})

	it('creates folders as trailing-slash marker objects', async () => {
		mockRequestUrl().mockResolvedValueOnce(
			emptyResponse(200, { etag: '"marker"' }),
		)
		const client = createS3WebDAVClient(config)

		await client.createDirectory('/Vault/empty', { recursive: true })

		const params = mockRequestUrl().mock.calls[0][0] as { url: string }
		expect(new URL(params.url).pathname).toBe('/obsidian/Vault/empty/')
	})

	it('supports Range GET through customRequest for chunked downloads', async () => {
		const chunk = new TextEncoder().encode('abcde')
		mockRequestUrl().mockResolvedValueOnce(
			binaryResponse(chunk, 206, { etag: '"range-etag"' }),
		)
		const client = createS3WebDAVClient(config)

		const response = await client.customRequest('/Vault/big.bin', {
			method: 'GET',
			headers: { Range: 'bytes=5-9' },
		})

		const params = mockRequestUrl().mock.calls[0][0] as {
			headers: Record<string, string>
		}
		expect(params.headers.range).toBe('bytes=5-9')
		expect(response.status).toBe(206)
		expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('abcde')
	})

	it('reports S3 error code and message from error responses', async () => {
		mockRequestUrl().mockResolvedValueOnce(
			textResponse(errorXml('AccessDenied', 'Access Denied'), 403),
		)
		const client = createS3WebDAVClient(config)

		const error = await client
			.getFileContents('/Vault/a.md')
			.catch((caught: unknown) => caught)
		expect(error).toBeInstanceOf(S3RequestError)
		expect((error as S3RequestError).status).toBe(403)
		expect((error as S3RequestError).message).toContain('AccessDenied')
	})

	it('retries transient 503 responses before succeeding', async () => {
		mockRequestUrl()
			.mockResolvedValueOnce(
				textResponse(errorXml('SlowDown', 'Please reduce your request'), 503),
			)
			.mockResolvedValueOnce(emptyResponse(200, { etag: '"retried"' }))
		const client = createS3WebDAVClient(config)

		await expect(
			client.putFileContents('/Vault/a.md', 'retry'),
		).resolves.toBe(true)
		expect(mockRequestUrl()).toHaveBeenCalledTimes(2)
	})
})

describe('listS3Directory', () => {
	it('lists immediate files and child folders with delimiter pagination', async () => {
		mockRequestUrl()
			.mockResolvedValueOnce(
				textResponse(
					listXml({
						keys: [{ key: 'obsidian/Vault/a.md', size: 5 }],
						prefixes: ['obsidian/Vault/dir/'],
						truncated: true,
						nextToken: 'next',
					}),
				),
			)
			.mockResolvedValueOnce(
				textResponse(
					listXml({
						keys: [{ key: 'obsidian/Vault/b.md', size: 7 }],
					}),
				),
			)

		const items = await listS3Directory(config, '/Vault')

		const firstUrl = new URL(
			(mockRequestUrl().mock.calls[0][0] as { url: string }).url,
		)
		expect(firstUrl.searchParams.get('delimiter')).toBe('/')
		expect(firstUrl.searchParams.get('prefix')).toBe('obsidian/Vault/')
		const secondUrl = new URL(
			(mockRequestUrl().mock.calls[1][0] as { url: string }).url,
		)
		expect(secondUrl.searchParams.get('continuation-token')).toBe('next')

		expect(
			items.map((item) => [item.filename, item.type, item.size]),
		).toEqual([
			['/Vault/a.md', 'file', 5],
			['/Vault/dir', 'directory', 0],
			['/Vault/b.md', 'file', 7],
		])
	})
})
