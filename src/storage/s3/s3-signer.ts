const AWS_ALGORITHM = 'AWS4-HMAC-SHA256'
const S3_SERVICE = 's3'
const REQUEST_TERMINATOR = 'aws4_request'
const HEX = '0123456789abcdef'

export interface S3SignerConfig {
	accessKeyId: string
	secretAccessKey: string
	region: string
}

export interface SignedRequest {
	headers: Record<string, string>
	canonicalRequest: string
	stringToSign: string
	signature: string
}

/** Encode a value according to the AWS Signature V4 URI encoding rules. */
export function awsUriEncode(value: string, encodeSlash = true): string {
	const bytes = new TextEncoder().encode(value)
	let encoded = ''

	for (const byte of bytes) {
		const isUnreserved =
			(byte >= 0x41 && byte <= 0x5a) ||
			(byte >= 0x61 && byte <= 0x7a) ||
			(byte >= 0x30 && byte <= 0x39) ||
			byte === 0x2d ||
			byte === 0x2e ||
			byte === 0x5f ||
			byte === 0x7e

		if (isUnreserved || (!encodeSlash && byte === 0x2f)) {
			encoded += String.fromCharCode(byte)
		} else {
			encoded += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
		}
	}

	return encoded
}

export async function sha256Hex(data: BufferSource): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', data)
	return bytesToHex(new Uint8Array(digest))
}

export class S3Signer {
	constructor(private readonly config: S3SignerConfig) {}

	async sign(
		method: string,
		url: URL | string,
		payloadHash: string,
		requestHeaders: Record<string, string> = {},
		now: Date = new Date(),
	): Promise<SignedRequest> {
		this.assertCredentials()

		const requestUrl = typeof url === 'string' ? new URL(url) : url
		const amzDate = toAmzDate(now)
		const dateStamp = amzDate.slice(0, 8)
		const headers = normalizeHeaders(requestHeaders)

		headers.delete('authorization')
		headers.delete('host')
		headers.set('host', requestUrl.host)
		headers.set('x-amz-date', amzDate)
		headers.set('x-amz-content-sha256', payloadHash)

		const sortedHeaderNames = [...headers.keys()].sort()
		const signedHeaders = sortedHeaderNames.join(';')
		const canonicalHeaders = sortedHeaderNames
			.map((name) => `${name}:${headers.get(name) ?? ''}\n`)
			.join('')
		const canonicalRequest = [
			method.toUpperCase(),
			canonicalizePath(requestUrl.pathname),
			canonicalizeQuery(requestUrl.searchParams),
			canonicalHeaders,
			signedHeaders,
			payloadHash,
		].join('\n')

		const credentialScope = `${dateStamp}/${this.config.region}/${S3_SERVICE}/${REQUEST_TERMINATOR}`
		const stringToSign = [
			AWS_ALGORITHM,
			amzDate,
			credentialScope,
			await sha256Hex(new TextEncoder().encode(canonicalRequest)),
		].join('\n')

		const signingKey = await deriveSigningKey(
			this.config.secretAccessKey,
			dateStamp,
			this.config.region,
		)
		const signature = bytesToHex(
			new Uint8Array(
				await hmacSha256(signingKey, new TextEncoder().encode(stringToSign)),
			),
		)

		const outgoingHeaders: Record<string, string> = {}
		for (const [name, value] of headers) {
			if (name !== 'host') {
				outgoingHeaders[name] = value
			}
		}

		outgoingHeaders.authorization = [
			`${AWS_ALGORITHM} Credential=${this.config.accessKeyId}/${credentialScope}`,
			`SignedHeaders=${signedHeaders}`,
			`Signature=${signature}`,
		].join(', ')

		return {
			headers: outgoingHeaders,
			canonicalRequest,
			stringToSign,
			signature,
		}
	}

	private assertCredentials(): void {
		if (!this.config.accessKeyId.trim()) {
			throw new Error('S3 Access Key ID 不能为空。')
		}
		if (!this.config.secretAccessKey) {
			throw new Error('S3 Secret Access Key 不能为空。')
		}
		if (!this.config.region.trim()) {
			throw new Error('S3 Region 不能为空。')
		}
	}
}

function normalizeHeaders(headers: Record<string, string>): Map<string, string> {
	const normalized = new Map<string, string>()
	for (const [rawName, rawValue] of Object.entries(headers)) {
		const name = rawName.trim().toLowerCase()
		if (!name) {
			continue
		}
		normalized.set(name, rawValue.trim().replace(/\s+/g, ' '))
	}
	return normalized
}

function canonicalizePath(pathname: string): string {
	const path = pathname || '/'
	let canonical = ''

	for (let index = 0; index < path.length; index += 1) {
		const character = path[index]
		if (character === '/') {
			canonical += '/'
			continue
		}

		if (
			character === '%' &&
			isHexDigit(path[index + 1]) &&
			isHexDigit(path[index + 2])
		) {
			canonical += `%${path.slice(index + 1, index + 3).toUpperCase()}`
			index += 2
			continue
		}

		canonical += awsUriEncode(character)
	}

	return canonical.startsWith('/') ? canonical : `/${canonical}`
}

function canonicalizeQuery(searchParams: URLSearchParams): string {
	const pairs: Array<[string, string]> = []
	for (const [name, value] of searchParams.entries()) {
		pairs.push([awsUriEncode(name), awsUriEncode(value)])
	}

	pairs.sort(([leftName, leftValue], [rightName, rightValue]) => {
		if (leftName === rightName) {
			return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0
		}
		return leftName < rightName ? -1 : leftName > rightName ? 1 : 0
	})

	return pairs.map(([name, value]) => `${name}=${value}`).join('&')
}

function toAmzDate(date: Date): string {
	if (Number.isNaN(date.getTime())) {
		throw new Error('无效的签名时间。')
	}
	return date.toISOString().replace(/[:-]|\.\d{3}/g, '')
}

async function deriveSigningKey(
	secretAccessKey: string,
	dateStamp: string,
	region: string,
): Promise<ArrayBuffer> {
	const dateKey = await hmacSha256(
		new TextEncoder().encode(`AWS4${secretAccessKey}`),
		new TextEncoder().encode(dateStamp),
	)
	const regionKey = await hmacSha256(
		dateKey,
		new TextEncoder().encode(region),
	)
	const serviceKey = await hmacSha256(
		regionKey,
		new TextEncoder().encode(S3_SERVICE),
	)
	return hmacSha256(
		serviceKey,
		new TextEncoder().encode(REQUEST_TERMINATOR),
	)
}

async function hmacSha256(
	key: BufferSource,
	data: BufferSource,
): Promise<ArrayBuffer> {
	const cryptoKey = await crypto.subtle.importKey(
		'raw',
		key,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	)
	return crypto.subtle.sign('HMAC', cryptoKey, data)
}

function bytesToHex(bytes: Uint8Array): string {
	let result = ''
	for (const byte of bytes) {
		result += HEX[byte >>> 4] + HEX[byte & 0x0f]
	}
	return result
}

function isHexDigit(value: string | undefined): boolean {
	return value !== undefined && /^[0-9a-f]/i.test(value)
}
