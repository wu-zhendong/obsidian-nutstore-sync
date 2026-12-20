import { XMLParser } from 'fast-xml-parser'
import { decode as decodeHtmlEntities } from 'html-entities'
import type { RequestUrlResponse } from 'obsidian'
import requestUrl from '~/utils/request-url'
import sleep from '~/utils/sleep'
import { S3RequestError } from './s3-errors'
import {
	awsUriEncode,
	sha256Hex,
	S3Signer,
} from './s3-signer'
import { normalizeS3Prefix, type S3ClientConfig } from './s3-config'

const EMPTY_BODY = new ArrayBuffer(0)
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504])
const MAX_ATTEMPTS = 3

export interface S3Object {
	/** Key relative to the configured prefix. */
	key: string
	etag: string
	size: number
	lastModified: number
}

export interface S3ListPage {
	objects: S3Object[]
	prefixes: string[]
	isTruncated: boolean
	nextContinuationToken?: string
}

export interface S3ObjectHead {
	etag: string
	size: number
	lastModified: number
}

export interface S3GetObjectResult {
	data: ArrayBuffer
	status: number
	etag: string
}

export interface S3ListOptions {
	/** Prefix relative to the configured root prefix. */
	prefix?: string
	delimiter?: string
	maxKeys?: number
	continuationToken?: string
}

/**
 * Minimal S3 REST client using AWS Signature V4 over Obsidian's requestUrl.
 * All keys are relative to the configured root prefix.
 */
export class S3Client {
	private readonly config: S3ClientConfig
	private readonly endpoint: URL
	private readonly rootPrefix: string
	private readonly signer: S3Signer

	constructor(config: S3ClientConfig) {
		this.config = {
			...config,
			endpoint: config.endpoint.trim(),
			region: config.region.trim(),
			bucket: config.bucket.trim(),
			accessKeyId: config.accessKeyId.trim(),
		}
		this.endpoint = parseEndpoint(this.config.endpoint)
		this.rootPrefix = normalizeS3Prefix(this.config.prefix)
		this.signer = new S3Signer(this.config)
		validateConfiguration(this.config)
	}

	/** Lightweight connectivity check: one ListObjectsV2 page with max-keys=1. */
	async testConnection(): Promise<void> {
		const page = await this.listPage({ maxKeys: 1 })
		void page
	}

	async listPage(options: S3ListOptions = {}): Promise<S3ListPage> {
		const url = this.buildBucketUrl()
		url.searchParams.set('list-type', '2')
		if (options.delimiter) {
			url.searchParams.set('delimiter', options.delimiter)
		}
		if (options.maxKeys !== undefined) {
			url.searchParams.set('max-keys', String(options.maxKeys))
		}
		const fullPrefix = this.makeFullPrefix(options.prefix)
		if (fullPrefix) {
			url.searchParams.set('prefix', fullPrefix)
		}
		if (options.continuationToken) {
			url.searchParams.set('continuation-token', options.continuationToken)
		}

		const response = await this.sendRequest('GET', url)
		ensureSuccess(response, '列出 S3 对象', [200])
		const page = parseListObjectsResponse(response.text)

		const filterRelative = (key: string): string | undefined => {
			if (this.rootPrefix && !key.startsWith(this.rootPrefix)) {
				return undefined
			}
			const relativeKey = key.slice(this.rootPrefix.length)
			return relativeKey || undefined
		}

		const objects: S3Object[] = []
		for (const object of page.objects) {
			const relativeKey = filterRelative(object.key)
			if (relativeKey === undefined) continue
			objects.push({ ...object, key: relativeKey })
		}
		const prefixes: string[] = []
		for (const prefix of page.prefixes) {
			const relativePrefix = filterRelative(prefix)
			if (relativePrefix === undefined) continue
			prefixes.push(relativePrefix)
		}

		if (page.isTruncated && !page.nextContinuationToken) {
			throw new Error(
				'S3 ListObjectsV2 响应标记为截断，但未返回 ContinuationToken。',
			)
		}

		return {
			objects,
			prefixes,
			isTruncated: page.isTruncated,
			nextContinuationToken: page.isTruncated
				? page.nextContinuationToken
				: undefined,
		}
	}

	async listAllObjects(
		prefix = '',
		onPage?: (objects: S3Object[]) => void,
	): Promise<S3Object[]> {
		const objects: S3Object[] = []
		let continuationToken: string | undefined
		do {
			const page = await this.listPage({ prefix, continuationToken })
			objects.push(...page.objects)
			onPage?.(page.objects)
			continuationToken = page.isTruncated
				? page.nextContinuationToken
				: undefined
		} while (continuationToken)
		return objects
	}

	async headObject(relativeKey: string): Promise<S3ObjectHead | null> {
		const response = await this.sendRequest('HEAD', this.buildObjectUrl(relativeKey))
		if (response.status === 404) {
			return null
		}
		ensureSuccess(response, `读取 S3 对象元数据 ${relativeKey}`, [200])
		const etag = normalizeETag(getResponseHeader(response.headers, 'etag'))
		if (!etag) {
			throw new Error(`S3 HEAD 响应缺少 ETag：${relativeKey}`)
		}
		return {
			etag,
			size: parseIntegerHeader(
				getResponseHeader(response.headers, 'content-length'),
			),
			lastModified: parseDateHeader(
				getResponseHeader(response.headers, 'last-modified'),
			),
		}
	}

	async getObject(
		relativeKey: string,
		range?: { start: number; end: number },
	): Promise<S3GetObjectResult> {
		const headers: Record<string, string> = {}
		if (range) {
			headers.Range = `bytes=${range.start}-${range.end}`
		}
		const response = await this.sendRequest(
			'GET',
			this.buildObjectUrl(relativeKey),
			EMPTY_BODY,
			headers,
		)
		ensureSuccess(response, `下载 S3 对象 ${relativeKey}`, [200, 206])
		return {
			data: response.arrayBuffer,
			status: response.status,
			etag: normalizeETag(getResponseHeader(response.headers, 'etag')),
		}
	}

	async putObject(
		relativeKey: string,
		data: ArrayBuffer,
		contentType = 'application/octet-stream',
	): Promise<{ etag: string }> {
		const response = await this.sendRequest(
			'PUT',
			this.buildObjectUrl(relativeKey),
			data,
			{
				'content-type': contentType,
			},
		)
		ensureSuccess(response, `上传 S3 对象 ${relativeKey}`, [200])
		return {
			etag: normalizeETag(getResponseHeader(response.headers, 'etag')),
		}
	}

	async deleteObject(relativeKey: string): Promise<void> {
		const response = await this.sendRequest(
			'DELETE',
			this.buildObjectUrl(relativeKey),
		)
		ensureSuccess(response, `删除 S3 对象 ${relativeKey}`, [200, 204])
	}

	private async sendRequest(
		method: string,
		url: URL,
		body: ArrayBuffer = EMPTY_BODY,
		headers: Record<string, string> = {},
	): Promise<RequestUrlResponse> {
		const payloadHash = await sha256Hex(body)
		const needsBody = method !== 'GET' && method !== 'HEAD'

		for (let attempt = 1; ; attempt += 1) {
			const signed = await this.signer.sign(method, url, payloadHash, headers)
			let response: RequestUrlResponse
			try {
				response = await requestUrl({
					url: url.toString(),
					method,
					headers: signed.headers,
					body: needsBody ? body : undefined,
					throw: false,
				})
			} catch (error) {
				if (attempt < MAX_ATTEMPTS) {
					await sleep(attempt * 500)
					continue
				}
				throw new S3RequestError(
					`S3 网络请求失败 (${method} ${url.host})：${formatUnknownError(error)}`,
					0,
				)
			}
			if (RETRYABLE_STATUSES.has(response.status) && attempt < MAX_ATTEMPTS) {
				await sleep(attempt * 500)
				continue
			}
			return response
		}
	}

	private buildObjectUrl(relativeKey: string): URL {
		const url = this.buildBucketUrl()
		const fullKey = `${this.rootPrefix}${relativeKey}`
		const encodedKey = fullKey
			.split('/')
			.map((part) => awsUriEncode(part))
			.join('/')
		url.pathname = `${url.pathname.replace(/\/+$/, '')}/${encodedKey}`
		return url
	}

	private buildBucketUrl(): URL {
		const url = new URL(this.endpoint.toString())
		url.username = ''
		url.password = ''
		url.search = ''
		url.hash = ''

		if (this.config.forcePathStyle) {
			const basePath = url.pathname.replace(/\/+$/, '')
			url.pathname = `${basePath}/${awsUriEncode(this.config.bucket)}`
		} else {
			url.hostname = `${this.config.bucket}.${url.hostname}`
		}
		return url
	}

	private makeFullPrefix(relativePrefix: string | undefined): string {
		const normalizedRelativePrefix = (relativePrefix ?? '')
			.trim()
			.replace(/\\/g, '/')
			.replace(/^\/+/, '')
		return `${this.rootPrefix}${normalizedRelativePrefix}`
	}
}

interface ParsedListPage {
	objects: S3Object[]
	prefixes: string[]
	isTruncated: boolean
	nextContinuationToken?: string
}

const xmlParser = new XMLParser({
	ignoreAttributes: true,
	removeNSPrefix: true,
	parseTagValue: false,
	numberParseOptions: { eNotation: false, hex: false, leadingZeros: false },
	processEntities: false,
	isArray: (name) => name === 'Contents' || name === 'CommonPrefixes',
})

function parseListObjectsResponse(xml: string): ParsedListPage {
	let root: Record<string, unknown>
	try {
		const parsed = xmlParser.parse(xml) as Record<string, unknown>
		if (parsed.Error) {
			const error = parsed.Error as Record<string, string>
			throw new S3RequestError(
				`S3 ListObjectsV2 错误：${[error.Code, error.Message]
					.filter(Boolean)
					.join(' - ')}`,
				0,
			)
		}
		const listResult = parsed.ListBucketResult as
			| Record<string, unknown>
			| undefined
		if (!listResult) {
			throw new Error('无法解析 S3 ListObjectsV2 XML 响应。')
		}
		root = listResult
	} catch (error) {
		if (error instanceof S3RequestError) throw error
		throw new Error(
			`无法解析 S3 ListObjectsV2 XML 响应：${formatUnknownError(error)}`,
			{ cause: error },
		)
	}

	const contents = asArray(root.Contents) as Array<Record<string, string>>
	// `processEntities` is disabled on the parser, so XML entities in keys
	// (`&amp;`, `&lt;`, ...) must be decoded explicitly. Otherwise S3 keys
	// containing `&` (e.g. `【Q&A】.md`) never match the local filename and the
	// sync treats the remote file as deleted and the local file as new.
	const objects = contents.map((item) => ({
		key: decodeHtmlEntities(textValue(item.Key)),
		etag: normalizeETag(textValue(item.ETag)),
		size: Number(textValue(item.Size).trim() || '0'),
		lastModified:
			Date.parse(textValue(item.LastModified).trim()) || 0,
	}))

	const commonPrefixes = asArray(root.CommonPrefixes) as Array<
		Record<string, string>
	>
	const prefixes = commonPrefixes
		.map((item) => decodeHtmlEntities(textValue(item.Prefix)))
		.filter(Boolean)

	const isTruncated = textValue(root.IsTruncated).trim().toLowerCase() === 'true'
	const nextContinuationToken =
		textValue(root.NextContinuationToken).trim() || undefined

	return { objects, prefixes, isTruncated, nextContinuationToken }
}

function asArray(value: unknown): unknown[] {
	if (value === undefined || value === null) return []
	return Array.isArray(value) ? value : [value]
}

function primitiveToString(value: unknown): string | undefined {
	if (typeof value === 'string') return value
	if (typeof value === 'number' || typeof value === 'boolean') {
		return value.toString()
	}
	return undefined
}

function textValue(value: unknown): string {
	const primitive = primitiveToString(value)
	if (primitive !== undefined) return primitive
	if (value && typeof value === 'object') {
		const inner = (value as { '#text'?: unknown })['#text']
		return primitiveToString(inner) ?? ''
	}
	return ''
}

function parseEndpoint(endpoint: string): URL {
	if (!endpoint) {
		throw new Error('S3 Endpoint 不能为空。')
	}

	let url: URL
	try {
		url = new URL(endpoint)
	} catch {
		throw new Error('S3 Endpoint 不是有效的 URL。')
	}

	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new Error('S3 Endpoint 必须使用 http:// 或 https://。')
	}
	if (!url.hostname) {
		throw new Error('S3 Endpoint 缺少主机名。')
	}
	return url
}

function validateConfiguration(config: S3ClientConfig): void {
	if (!config.bucket) {
		throw new Error('S3 Bucket 不能为空。')
	}
	if (!config.region) {
		throw new Error('S3 Region 不能为空。')
	}
	if (!config.accessKeyId) {
		throw new Error('S3 Access Key ID 不能为空。')
	}
	if (!config.secretAccessKey) {
		throw new Error('S3 Secret Access Key 不能为空。')
	}
}

function ensureSuccess(
	response: RequestUrlResponse,
	operation: string,
	expectedStatuses: number[],
): void {
	if (expectedStatuses.includes(response.status)) {
		return
	}

	const errorDetails = extractS3Error(response.text)
	const detailsSuffix = errorDetails ? `：${errorDetails}` : ''
	throw new S3RequestError(
		`${operation}失败（HTTP ${response.status}）${detailsSuffix}`,
		response.status,
	)
}

function extractS3Error(text: string): string {
	if (!text || !text.trim()) {
		return ''
	}

	try {
		const parsed = xmlParser.parse(text) as Record<string, unknown>
		const error = parsed.Error as Record<string, unknown> | undefined
		if (error) {
			const code = textValue(error.Code).trim()
			const message = textValue(error.Message).trim()
			if (code || message) {
				return [code, message].filter(Boolean).join(' - ')
			}
		}
	} catch {
		// Fall back to the response text below.
	}

	return text.trim().slice(0, 500)
}

function getResponseHeader(
	headers: Record<string, string>,
	name: string,
): string {
	const target = name.toLowerCase()
	const entry = Object.entries(headers ?? {}).find(
		([headerName]) => headerName.toLowerCase() === target,
	)
	return entry?.[1] ?? ''
}

export function normalizeETag(etag: string): string {
	return etag.trim().replace(/^"|"$/g, '')
}

function parseIntegerHeader(value: string): number {
	const parsed = Number.parseInt(value, 10)
	return Number.isFinite(parsed) ? parsed : 0
}

function parseDateHeader(value: string): number {
	const parsed = Date.parse(value)
	return Number.isFinite(parsed) ? parsed : 0
}

function formatUnknownError(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
