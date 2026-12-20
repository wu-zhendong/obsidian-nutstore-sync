import type { RequestUrlResponse } from 'obsidian'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NutstoreSettings } from '~/settings'
import requestUrl from '~/utils/request-url'
import { S3Traversal } from './traverse-s3'

vi.mock('~/utils/request-url', () => ({ default: vi.fn() }))
vi.mock('~/utils/sleep', () => ({ default: vi.fn(async () => {}) }))

const settings = {
	storageProvider: 's3',
	s3: {
		endpoint: 'https://s3.example.com',
		region: 'us-east-1',
		bucket: 'vault-bucket',
		accessKeyId: 'AKID',
		secretAccessKey: 'SECRET',
		prefix: 'obsidian',
		forcePathStyle: false,
	},
} as unknown as NutstoreSettings

function listXml(options: {
	keys: Array<{ key: string; size?: number; lastModified?: string }>
	truncated?: boolean
	nextToken?: string
}): string {
	const contents = options.keys
		.map(
			(item) =>
				`<Contents><Key>${item.key}</Key><LastModified>${item.lastModified ?? '2026-01-02T03:04:05.000Z'}</LastModified><ETag>"e"</ETag><Size>${item.size ?? 0}</Size></Contents>`,
		)
		.join('')
	return `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
<IsTruncated>${options.truncated ? 'true' : 'false'}</IsTruncated>
${options.nextToken ? `<NextContinuationToken>${options.nextToken}</NextContinuationToken>` : ''}
${contents}
</ListBucketResult>`
}

function xmlResponse(xml: string): RequestUrlResponse {
	return {
		status: 200,
		headers: {},
		text: xml,
		arrayBuffer: new ArrayBuffer(0),
	} as unknown as RequestUrlResponse
}

beforeEach(() => {
	vi.resetAllMocks()
})

describe('S3Traversal', () => {
	it('lists objects under the remote base dir and synthesizes folders', async () => {
		vi.mocked(requestUrl)
			.mockResolvedValueOnce(
				xmlResponse(
					listXml({
						keys: [
							{
								key: 'obsidian/Vault/a.md',
								size: 3,
								lastModified: '2026-01-02T03:04:05.000Z',
							},
							{ key: 'obsidian/Vault/dir/b.md', size: 5 },
						],
						truncated: true,
						nextToken: 'page-2',
					}),
				),
			)
			.mockResolvedValueOnce(
				xmlResponse(
					listXml({
						keys: [
							{ key: 'obsidian/Vault/dir/sub/c.md', size: 7 },
							{ key: 'obsidian/Vault/empty/' },
						],
					}),
				),
			)

		const progress = vi.fn()
		const stats = await new S3Traversal({
			settings,
			remoteBaseDir: '/Vault/',
			onProgress: progress,
		}).traverse()

		const firstUrl = new URL(
			(vi.mocked(requestUrl).mock.calls[0][0] as { url: string }).url,
		)
		expect(firstUrl.searchParams.get('prefix')).toBe('obsidian/Vault/')
		const secondUrl = new URL(
			(vi.mocked(requestUrl).mock.calls[1][0] as { url: string }).url,
		)
		expect(secondUrl.searchParams.get('continuation-token')).toBe('page-2')

		expect(stats.map((stat) => stat.path).sort()).toEqual([
			'/Vault/a.md',
			'/Vault/dir',
			'/Vault/dir/b.md',
			'/Vault/dir/sub',
			'/Vault/dir/sub/c.md',
			'/Vault/empty',
		])

		const file = stats.find((stat) => stat.path === '/Vault/a.md')
		expect(file).toMatchObject({
			isDir: false,
			size: 3,
			basename: 'a.md',
			mtime: Date.parse('2026-01-02T03:04:05.000Z'),
		})
		const dir = stats.find((stat) => stat.path === '/Vault/dir')
		expect(dir).toMatchObject({ isDir: true, basename: 'dir' })
		const empty = stats.find((stat) => stat.path === '/Vault/empty')
		expect(empty).toMatchObject({ isDir: true })

		expect(progress).toHaveBeenCalledWith(
			expect.objectContaining({ phase: 'complete' }),
		)
	})

	it('decodes XML entities in object keys', async () => {
		vi.mocked(requestUrl).mockResolvedValueOnce(
			xmlResponse(
				listXml({
					keys: [
						{ key: 'obsidian/Vault/【Q&amp;A】策略 &lt;v1&gt;.md', size: 1 },
					],
				}),
			),
		)

		const stats = await new S3Traversal({
			settings,
			remoteBaseDir: '/Vault/',
		}).traverse()

		expect(stats.map((stat) => stat.path).sort()).toEqual([
			'/Vault/【Q&A】策略 <v1>.md',
		])
	})

	it('lists the whole prefix root when remoteBaseDir is root', async () => {
		vi.mocked(requestUrl).mockResolvedValueOnce(
			xmlResponse(listXml({ keys: [{ key: 'obsidian/root.md', size: 1 }] })),
		)

		const stats = await new S3Traversal({
			settings,
			remoteBaseDir: '/',
		}).traverse()

		const url = new URL(
			(vi.mocked(requestUrl).mock.calls[0][0] as { url: string }).url,
		)
		expect(url.searchParams.get('prefix')).toBe('obsidian/')
		expect(stats.map((stat) => stat.path)).toEqual(['/root.md'])
	})
})
