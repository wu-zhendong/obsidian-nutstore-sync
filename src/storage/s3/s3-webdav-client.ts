import { basename } from 'path-browserify'
import type { FileStat } from 'webdav'
import type { S3ClientConfig } from './s3-config'
import { S3Client, type S3ObjectHead } from './s3-client'
import { S3RequestError } from './s3-errors'

const EMPTY_BODY = new ArrayBuffer(0)
const DELETE_CONCURRENCY = 8

/**
 * Maps a remote path (e.g. `/Vault/note.md`) to an S3 key relative to the
 * configured prefix. Rejects traversal segments so a sync path can never
 * escape the configured prefix.
 */
function toRelativeKey(path: string): string {
	const normalized = path
		.replace(/\\/g, '/')
		.replace(/^\/+/, '')
		.replace(/\/{2,}/g, '/')
		.replace(/\/+$/, '')
	if (!normalized) return ''
	if (normalized.split('/').some((segment) => segment === '.' || segment === '..')) {
		throw new Error(`S3 对象路径不能包含 . 或 .. 段：${path}`)
	}
	return normalized
}

function toFileStat(relativeKey: string, head: S3ObjectHead): FileStat {
	const filename = `/${relativeKey}`
	return {
		filename,
		basename: basename(filename),
		lastmod: new Date(head.lastModified).toISOString(),
		size: head.size,
		type: 'file',
		etag: head.etag || null,
	}
}

function toDirectoryStat(relativeKey: string): FileStat {
	const filename = `/${relativeKey}`
	return {
		filename,
		basename: basename(filename),
		lastmod: new Date(0).toISOString(),
		size: 0,
		type: 'directory',
		etag: null,
	}
}

/**
 * Lists the immediate children of a remote directory using S3 delimiter
 * listing. S3 has no real directories, so child folders are synthesized from
 * CommonPrefixes and from objects carrying a trailing slash marker.
 */
export async function listS3Directory(
	config: S3ClientConfig,
	remotePath: string,
): Promise<FileStat[]> {
	const client = new S3Client(config)
	return listDirectoryWithClient(client, remotePath)
}

async function listDirectoryWithClient(
	client: S3Client,
	remotePath: string,
): Promise<FileStat[]> {
	const relative = toRelativeKey(remotePath)
	const prefix = relative ? `${relative}/` : ''
	const result: FileStat[] = []
	const seen = new Set<string>()
	let continuationToken: string | undefined

	do {
		const page = await client.listPage({
			prefix,
			delimiter: '/',
			continuationToken,
		})

		for (const object of page.objects) {
			if (object.key === prefix || object.key.endsWith('/')) continue
			const path = `/${object.key}`
			if (seen.has(path)) continue
			seen.add(path)
			result.push(toFileStat(object.key, object))
		}

		for (const dirPrefix of page.prefixes) {
			const dirKey = dirPrefix.replace(/\/+$/, '')
			if (!dirKey) continue
			const path = `/${dirKey}`
			if (seen.has(path)) continue
			seen.add(path)
			result.push(toDirectoryStat(dirKey))
		}

		continuationToken = page.isTruncated
			? page.nextContinuationToken
			: undefined
	} while (continuationToken)

	return result
}

function parseRangeHeader(
	value: string | undefined,
): { start: number; end: number } | undefined {
	if (!value) return undefined
	const match = /^bytes=(\d+)-(\d+)$/i.exec(value.trim())
	if (!match) return undefined
	return {
		start: Number.parseInt(match[1], 10),
		end: Number.parseInt(match[2], 10),
	}
}

async function contentToArrayBuffer(content: unknown): Promise<ArrayBuffer> {
	if (content instanceof ArrayBuffer) return content
	if (typeof content === 'string') {
		const encoded = new TextEncoder().encode(content)
		return encoded.buffer.slice(
			encoded.byteOffset,
			encoded.byteOffset + encoded.byteLength,
		)
	}
	if (ArrayBuffer.isView(content)) {
		const view = new Uint8Array(
			content.buffer,
			content.byteOffset,
			content.byteLength,
		)
		const copy = new Uint8Array(view.byteLength)
		copy.set(view)
		return copy.buffer
	}
	if (typeof Blob !== 'undefined' && content instanceof Blob) {
		return await content.arrayBuffer()
	}
	throw new Error('不支持的 S3 上传内容类型。')
}

export interface S3PutFileOptions {
	overwrite?: boolean
	contentType?: string
	headers?: Record<string, string>
}

export interface S3GetFileOptions {
	format?: 'binary' | 'text'
	details?: boolean
}

/**
 * WebDAVClient-compatible facade backed by S3 REST API, so the existing sync
 * engine and tasks can run against S3-compatible object storage unchanged.
 */
export class S3WebDAVClient {
	private readonly client: S3Client

	constructor(config: S3ClientConfig) {
		this.client = new S3Client(config)
	}

	async testConnection(): Promise<void> {
		await this.client.testConnection()
	}

	async exists(path: string): Promise<boolean> {
		const relative = toRelativeKey(path)
		if (!relative) {
			await this.client.testConnection()
			return true
		}
		const head = await this.client.headObject(relative)
		if (head) return true
		const page = await this.client.listPage({
			prefix: `${relative}/`,
			maxKeys: 1,
		})
		return page.objects.length > 0 || page.prefixes.length > 0
	}

	async stat(path: string): Promise<FileStat> {
		const relative = toRelativeKey(path)
		if (!relative) {
			return toDirectoryStat('')
		}
		const head = await this.client.headObject(relative)
		if (head) return toFileStat(relative, head)
		const page = await this.client.listPage({
			prefix: `${relative}/`,
			maxKeys: 1,
		})
		if (page.objects.length > 0 || page.prefixes.length > 0) {
			return toDirectoryStat(relative)
		}
		throw new S3RequestError(`S3 对象不存在（HTTP 404）：${path}`, 404)
	}

	async createDirectory(
		path: string,
		_options?: { recursive?: boolean },
	): Promise<void> {
		const relative = toRelativeKey(path)
		if (!relative) return
		// A zero-byte object whose key ends with '/' persists an empty folder.
		await this.client.putObject(
			`${relative}/`,
			EMPTY_BODY,
			'application/x-directory',
		)
	}

	async putFileContents(
		path: string,
		content: unknown,
		options?: S3PutFileOptions,
	): Promise<boolean> {
		const relative = toRelativeKey(path)
		if (!relative) {
			throw new Error('S3 对象路径不能为空。')
		}
		const body = await contentToArrayBuffer(content)
		await this.client.putObject(
			relative,
			body,
			options?.contentType ?? 'application/octet-stream',
		)
		return true
	}

	async getFileContents(
		path: string,
		options?: S3GetFileOptions,
	): Promise<ArrayBuffer | string | Record<string, unknown>> {
		const relative = toRelativeKey(path)
		if (!relative) {
			throw new S3RequestError(`S3 对象不存在（HTTP 404）：${path}`, 404)
		}
		const result = await this.client.getObject(relative)
		if (options?.format === 'text') {
			const text = new TextDecoder().decode(result.data)
			return options.details
				? { data: text, etag: result.etag }
				: text
		}
		if (options?.details) {
			return { data: result.data, etag: result.etag }
		}
		return result.data
	}

	async deleteFile(path: string): Promise<void> {
		const relative = toRelativeKey(path)
		if (!relative) {
			throw new Error('不能删除 S3 根目录。')
		}
		// S3 folders are prefixes: remove every nested object (including the
		// trailing-slash folder marker) before deleting the exact key.
		const children = await this.client.listAllObjects(`${relative}/`)
		for (let index = 0; index < children.length; index += DELETE_CONCURRENCY) {
			await Promise.all(
				children
					.slice(index, index + DELETE_CONCURRENCY)
					.map((child) => this.client.deleteObject(child.key)),
			)
		}
		await this.client.deleteObject(relative)
	}

	async getDirectoryContents(path: string): Promise<FileStat[]> {
		return listDirectoryWithClient(this.client, path)
	}

	/**
	 * Supports the Range GET used by mobile chunked downloads.
	 */
	async customRequest(
		path: string,
		options: { method?: string; headers?: Record<string, string> } = {},
	): Promise<Response> {
		const method = (options.method ?? 'GET').toUpperCase()
		if (method !== 'GET') {
			throw new Error(`S3 客户端不支持自定义 ${method} 请求。`)
		}
		const relative = toRelativeKey(path)
		const headers = options.headers ?? {}
		const range =
			parseRangeHeader(headers.Range) ?? parseRangeHeader(headers.range)
		const result = await this.client.getObject(relative, range)
		const text = () => new TextDecoder().decode(result.data)
		const fakeResponse = {
			status: result.status,
			statusText: result.status === 206 ? 'Partial Content' : 'OK',
			ok: result.status >= 200 && result.status < 300,
			headers: result.etag
				? new Headers({ etag: `"${result.etag}"` })
				: new Headers(),
			arrayBuffer: async () => result.data,
			text: async () => text(),
			json: async (): Promise<unknown> => JSON.parse(text()) as unknown,
		}
		return fakeResponse as unknown as Response
	}
}

export function createS3WebDAVClient(config: S3ClientConfig): S3WebDAVClient {
	return new S3WebDAVClient(config)
}
