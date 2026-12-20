import { createClient, WebDAVClient } from 'webdav'
import NutstorePlugin from '../index'
import { getNutstoreDavEndpoint } from '../utils/nutstore-endpoints'
import { createRateLimitedWebDAVClient } from '../utils/rate-limited-client'
import { getS3ClientConfig, isS3Storage } from '../storage/s3/s3-config'
import {
	createS3WebDAVClient,
	S3WebDAVClient,
} from '../storage/s3/s3-webdav-client'
import { BaseService } from './service.interface'

function wrapWithCheck<T extends object>(client: T, check: () => void): T {
	return new Proxy(client, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver) as unknown
			if (typeof value === 'function') {
				const callable = value as (...args: unknown[]) => unknown
				return (...args: unknown[]) => {
					check()
					const result = callable.apply(target, args)
					if (
						result &&
						typeof (result as PromiseLike<unknown>).then === 'function'
					) {
						return (result as PromiseLike<unknown>).then(
							(resolved) => {
								check()
								return resolved
							},
							(error: unknown) => {
								check()
								throw error
							},
						)
					}
					check()
					return result
				}
			}
			return value
		},
	})
}

export class WebDAVService extends BaseService {
	constructor(private plugin: NutstorePlugin) {
		super()
	}

	private createS3Client(): S3WebDAVClient {
		return createS3WebDAVClient(getS3ClientConfig(this.plugin.settings))
	}

	async createWebDAVClient(
		check: () => void = () => {},
	): Promise<WebDAVClient> {
		const scope = this.plugin.sync.lifecycle.scope
		if (isS3Storage(this.plugin.settings)) {
			const client = this.createS3Client()
			scope.check()
			// S3 has no strict request-rate quota, so only cancellation checks apply.
			return wrapWithCheck(client, () => {
				scope.check()
				check()
			}) as unknown as WebDAVClient
		}
		const davEndpoint = getNutstoreDavEndpoint(this.plugin.settings)
		let client: WebDAVClient
		if (this.plugin.settings.loginMode === 'manual') {
			client = createClient(davEndpoint, {
				username: this.plugin.settings.account,
				password: this.plugin.settings.credential,
			})
		} else {
			const oauth = await this.plugin.getDecryptedOAuthInfo()
			client = createClient(davEndpoint, {
				username: oauth.username,
				password: oauth.access_token,
			})
		}
		scope.check()
		return createRateLimitedWebDAVClient(client, () => {
			scope.check()
			check()
		})
	}

	async checkWebDAVConnection(): Promise<{ error?: Error; success: boolean }> {
		try {
			if (isS3Storage(this.plugin.settings)) {
				await this.createS3Client().testConnection()
				return { success: true }
			}
			const client = await this.createWebDAVClient()
			return { success: await client.exists('/') }
		} catch (error) {
			const normalizedError =
				error instanceof Error ? error : new Error(String(error))
			return {
				error: normalizedError,
				success: false,
			}
		}
	}
}
