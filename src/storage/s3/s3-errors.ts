export class S3RequestError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message)
		this.name = 'S3RequestError'
	}
}
