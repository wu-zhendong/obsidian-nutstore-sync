import { dirname } from 'path-browserify'
import type { StatModel } from '~/model/stat.model'
import type { NutstoreSettings } from '~/settings'
import { getS3ClientConfig } from '~/storage/s3/s3-config'
import { S3Client } from '~/storage/s3/s3-client'
import { stdRemotePath } from './std-remote-path'
import type { WebDAVTraversalProgress } from './traverse-webdav'

export interface S3TraversalOptions {
	settings: NutstoreSettings
	remoteBaseDir: string
	onProgress?: (progress: WebDAVTraversalProgress) => void
	throwIfCancelled?: () => void
}

/**
 * Full remote scan for S3-compatible storage. S3 has no delta API, so each
 * sync lists every object under the remote base directory. Folders are
 * synthesized from key prefixes and trailing-slash folder markers.
 */
export class S3Traversal {
	private processedDirectories = 0
	private discoveredItems = 0
	private processedChanges = 0

	constructor(private readonly options: S3TraversalOptions) {}

	async traverse(): Promise<StatModel[]> {
		const check = () => this.options.throwIfCancelled?.()
		const client = new S3Client(getS3ClientConfig(this.options.settings))

		const base = stdRemotePath(this.options.remoteBaseDir)
		const baseKey = base.replace(/^\/+/, '').replace(/\/+$/, '')
		const basePath = baseKey ? `/${baseKey}` : '/'
		const prefix = baseKey ? `${baseKey}/` : ''

		this.emitProgress('scanning', base)
		check()

		const objects = await client.listAllObjects(prefix, (pageObjects) => {
			this.discoveredItems += pageObjects.length
			this.emitProgress('scanning', base)
		})
		check()

		const stats = new Map<string, StatModel>()

		const addDirectory = (dirPath: string, mtime?: number) => {
			if (!dirPath || dirPath === '/' || dirPath === basePath) return
			if (basePath !== '/' && !dirPath.startsWith(`${basePath}/`)) return
			const existing = stats.get(dirPath)
			if (!existing) {
				stats.set(dirPath, {
					path: dirPath,
					basename: dirPath.split('/').pop() || '',
					isDir: true,
					isDeleted: false,
					mtime: mtime ?? 0,
				})
				this.processedDirectories += 1
				return
			}
			if (
				existing.isDir &&
				mtime !== undefined &&
				mtime > (existing.mtime ?? 0)
			) {
				existing.mtime = mtime
			}
		}

		for (const object of objects) {
			check()
			const key = object.key.replace(/^\/+/, '')
			if (!key) continue
			if (prefix && !key.startsWith(prefix)) continue

			const isDirMarker = key.endsWith('/')
			const trimmedKey = key.replace(/\/+$/, '')
			if (!trimmedKey) continue
			const objectPath = `/${trimmedKey}`
			if (objectPath === basePath) continue

			if (isDirMarker) {
				addDirectory(objectPath, object.lastModified)
				continue
			}

			stats.set(objectPath, {
				path: objectPath,
				basename: objectPath.split('/').pop() || '',
				isDir: false,
				isDeleted: false,
				mtime: object.lastModified,
				size: object.size,
			})
			this.processedChanges += 1

			// S3 keys imply their parent folders.
			let parent = dirname(objectPath)
			while (parent && parent !== '/' && parent !== basePath) {
				addDirectory(parent, object.lastModified)
				const next = dirname(parent)
				if (next === parent) break
				parent = next
			}
		}

		this.emitProgress('complete')
		return [...stats.values()]
	}

	private emitProgress(
		phase: WebDAVTraversalProgress['phase'],
		currentPath?: string,
	): void {
		this.options.onProgress?.({
			phase,
			currentPath,
			processedDirectories: this.processedDirectories,
			queuedDirectories: 0,
			discoveredItems: this.discoveredItems,
			processedChanges: this.processedChanges,
		})
	}
}
