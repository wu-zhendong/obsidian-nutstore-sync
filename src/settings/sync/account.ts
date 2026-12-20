import { createOAuthUrl } from '@nutstore/sso-js'
import { Notice, Setting } from 'obsidian'
import LogoutConfirmModal from '~/components/LogoutConfirmModal'
import NutstoreEnterpriseBaseUrlModal from '~/components/NutstoreEnterpriseBaseUrlModal'
import i18n from '~/i18n'
import { isS3Storage } from '~/storage/s3/s3-config'
import { addClassTokens, removeClassTokens } from '~/utils/class-tokens'
import { OAuthResponse } from '~/utils/decrypt-ticket-response'
import { is503Error } from '~/utils/is-503-error'
import logger from '~/utils/logger'
import BaseSettings from '../settings.base'

type S3TextFieldKey =
	| 'endpoint'
	| 'region'
	| 'bucket'
	| 'accessKeyId'
	| 'secretAccessKey'
	| 'prefix'

export default class AccountSettings extends BaseSettings {
	readonly name = () => i18n.t('settings.sections.account')
	readonly showGroupHeading = true

	getSearchTerms(): string[] {
		return [
			i18n.t('settings.storageProvider.name'),
			i18n.t('settings.storageProvider.desc'),
			i18n.t('settings.storageProvider.nutstore'),
			i18n.t('settings.storageProvider.s3'),
			i18n.t('settings.s3.endpoint.name'),
			i18n.t('settings.s3.endpoint.desc'),
			i18n.t('settings.s3.region.name'),
			i18n.t('settings.s3.region.desc'),
			i18n.t('settings.s3.bucket.name'),
			i18n.t('settings.s3.bucket.desc'),
			i18n.t('settings.s3.accessKeyId.name'),
			i18n.t('settings.s3.accessKeyId.desc'),
			i18n.t('settings.s3.secretAccessKey.name'),
			i18n.t('settings.s3.secretAccessKey.desc'),
			i18n.t('settings.s3.prefix.name'),
			i18n.t('settings.s3.prefix.desc'),
			i18n.t('settings.s3.forcePathStyle.name'),
			i18n.t('settings.s3.forcePathStyle.desc'),
			i18n.t('settings.loginMode.name'),
			i18n.t('settings.help.name'),
			i18n.t('settings.enterpriseBaseUrl.name'),
			i18n.t('settings.account.name'),
			i18n.t('settings.account.desc'),
			i18n.t('settings.credential.name'),
			i18n.t('settings.credential.desc'),
			i18n.t('settings.login.name'),
			i18n.t('settings.checkConnection.name'),
			i18n.t('settings.checkConnection.desc'),
		]
	}

	private updateOAuthUrlTimer: number | null = null

	async display() {
		await this.hide()
		this.containerEl.empty()
		if (!this.plugin.sync.lifecycle.active) return

		new Setting(this.containerEl)
			.setName(i18n.t('settings.storageProvider.name'))
			.setDesc(i18n.t('settings.storageProvider.desc'))
			.addDropdown((dropdown) =>
				dropdown
					.addOption(
						'nutstore',
						i18n.t('settings.storageProvider.nutstore'),
					)
					.addOption('s3', i18n.t('settings.storageProvider.s3'))
					.setValue(this.plugin.settings.storageProvider)
					.onChange(async (value) => {
						this.plugin.settings.storageProvider =
							value === 's3' ? 's3' : 'nutstore'
						await this.plugin.settingsService.saveSettings()
						void this.display()
					}),
			)

		if (isS3Storage(this.plugin.settings)) {
			this.displayS3Settings()
			return
		}

		new Setting(this.containerEl)
			.setName(i18n.t('settings.loginMode.name'))
			.addDropdown((dropdown) =>
				dropdown
					.addOption('manual', i18n.t('settings.loginMode.manual'))
					.addOption('sso', i18n.t('settings.loginMode.sso'))
					.setValue(this.plugin.settings.loginMode)
					.onChange(async (value) => {
						this.plugin.settings.loginMode =
							value === 'manual' ? 'manual' : 'sso'
						await this.plugin.settingsService.saveSettings()
						void this.display()
					}),
			)

		if (this.settings.isSSO) {
			await this.displaySSOLoginSettings()
		} else {
			this.displayManualLoginSettings()
		}
	}

	async hide() {
		if (this.updateOAuthUrlTimer !== null) {
			window.clearInterval(this.updateOAuthUrlTimer)
			this.updateOAuthUrlTimer = null
		}
	}

	private displayS3Settings(): void {
		const s3 = this.plugin.settings.s3
		const textField = (
			key: S3TextFieldKey,
			labels: { name: string; desc: string; placeholder: string },
			options: { password?: boolean } = {},
		) => {
			new Setting(this.containerEl)
				.setName(labels.name)
				.setDesc(labels.desc)
				.addText((text) => {
					text
						.setPlaceholder(labels.placeholder)
						.setValue(s3[key])
						.onChange(async (value) => {
							s3[key] = value
							await this.plugin.settingsService.saveSettings()
						})
					if (options.password) {
						text.inputEl.type = 'password'
					}
				})
		}

		textField('endpoint', {
			name: i18n.t('settings.s3.endpoint.name'),
			desc: i18n.t('settings.s3.endpoint.desc'),
			placeholder: i18n.t('settings.s3.endpoint.placeholder'),
		})
		textField('region', {
			name: i18n.t('settings.s3.region.name'),
			desc: i18n.t('settings.s3.region.desc'),
			placeholder: i18n.t('settings.s3.region.placeholder'),
		})
		textField('bucket', {
			name: i18n.t('settings.s3.bucket.name'),
			desc: i18n.t('settings.s3.bucket.desc'),
			placeholder: i18n.t('settings.s3.bucket.placeholder'),
		})
		textField('accessKeyId', {
			name: i18n.t('settings.s3.accessKeyId.name'),
			desc: i18n.t('settings.s3.accessKeyId.desc'),
			placeholder: i18n.t('settings.s3.accessKeyId.placeholder'),
		})
		textField(
			'secretAccessKey',
			{
				name: i18n.t('settings.s3.secretAccessKey.name'),
				desc: i18n.t('settings.s3.secretAccessKey.desc'),
				placeholder: i18n.t('settings.s3.secretAccessKey.placeholder'),
			},
			{ password: true },
		)
		textField('prefix', {
			name: i18n.t('settings.s3.prefix.name'),
			desc: i18n.t('settings.s3.prefix.desc'),
			placeholder: i18n.t('settings.s3.prefix.placeholder'),
		})

		new Setting(this.containerEl)
			.setName(i18n.t('settings.s3.forcePathStyle.name'))
			.setDesc(i18n.t('settings.s3.forcePathStyle.desc'))
			.addToggle((toggle) =>
				toggle
					.setValue(s3.forcePathStyle === true)
					.onChange(async (value) => {
						s3.forcePathStyle = value
						await this.plugin.settingsService.saveSettings()
					}),
			)

		this.displayCheckConnection()
	}

	private displayManualLoginSettings(): void {
		const helper = new Setting(this.containerEl)
		addClassTokens(helper.descEl, ':uno: flex items-center flex-wrap gap-2')
		const anchor = helper.descEl.createEl('a', {
			href: 'https://help.jianguoyun.com/?p=2064',
			cls: ':uno: settings-helper-badge no-underline',
			text: i18n.t('settings.help.name'),
		})
		anchor.target = '_blank'
		const enterpriseAnchor = helper.descEl.createEl('a', {
			href: '#',
			cls: ':uno: settings-helper-badge no-underline',
			text: i18n.t('settings.enterpriseBaseUrl.name'),
		})
		enterpriseAnchor.addEventListener('click', (event) => {
			event.preventDefault()
			new NutstoreEnterpriseBaseUrlModal(this.plugin).open()
		})

		new Setting(this.containerEl)
			.setName(i18n.t('settings.account.name'))
			.setDesc(i18n.t('settings.account.desc'))
			.addText((text) =>
				text
					.setPlaceholder(i18n.t('settings.account.placeholder'))
					.setValue(this.plugin.settings.account)
					.onChange(async (value) => {
						this.plugin.settings.account = value
						await this.plugin.settingsService.saveSettings()
					}),
			)

		new Setting(this.containerEl)
			.setName(i18n.t('settings.credential.name'))
			.setDesc(i18n.t('settings.credential.desc'))
			.addText((text) => {
				text
					.setPlaceholder(i18n.t('settings.credential.placeholder'))
					.setValue(this.plugin.settings.credential)
					.onChange(async (value) => {
						this.plugin.settings.credential = value
						await this.plugin.settingsService.saveSettings()
					})
				text.inputEl.type = 'password'
			})

		this.displayCheckConnection()
	}

	private async displaySSOLoginSettings() {
		const scope = this.plugin.sync.lifecycle.scope
		let isLoggedIn = this.plugin.settings.oauthResponseText.length > 0
		let oauth: OAuthResponse | undefined
		if (isLoggedIn) {
			try {
				oauth = await this.plugin.getDecryptedOAuthInfo()
			} catch (e) {
				logger.error(e)
				isLoggedIn = false
			}
		}
		if (isLoggedIn && oauth?.username) {
			const el = new Setting(this.containerEl)
				.setName(i18n.t('settings.ssoStatus.loggedIn'))
				.setDesc(oauth.username)
				.addButton((button) => {
					button.buttonEl.addClass('mod-warning')
					button
						.setButtonText(i18n.t('settings.ssoStatus.logout'))
						.onClick(() => {
							new LogoutConfirmModal(this.app, async () => {
								this.plugin.settings.oauthResponseText = ''
								await this.plugin.settingsService.saveSettings()
								new Notice(i18n.t('settings.ssoStatus.logoutSuccess'))
								void this.display()
							}).open()
						})
				})
			addClassTokens(el.descEl, ':uno: max-w-full', ':uno: truncate')
			addClassTokens(el.infoEl, ':uno: max-w-full')
			this.displayCheckConnection()
		} else {
			const loginSetting = new Setting(this.containerEl)
				.setName(i18n.t('settings.ssoStatus.notLoggedIn'))
				.addButton(async (button) => {
					button.setButtonText(i18n.t('settings.login.name'))
					const ownerDocument = button.buttonEl.ownerDocument
					const anchor = ownerDocument.win.createEl('a')
					anchor.target = '_blank'
					button.buttonEl.parentElement?.appendChild(anchor)
					anchor.appendChild(button.buttonEl)
					anchor.href = await createOAuthUrl({
						app: 'obsidian',
					})
					if (scope.signal.aborted || !ownerDocument.contains(anchor)) return
					this.updateOAuthUrlTimer = window.setInterval(() => {
						void (async () => {
							const stillInDoc = ownerDocument.contains(anchor)
							if (stillInDoc && !scope.signal.aborted) {
								anchor.href = await createOAuthUrl({
									app: 'obsidian',
								})
							} else {
								window.clearInterval(this.updateOAuthUrlTimer!)
								this.updateOAuthUrlTimer = null
							}
						})()
					}, 60 * 1000)
				})

			const isWebViewerEnabled =
				this.app.internalPlugins?.getEnabledPluginById('webviewer') != null
			if (isWebViewerEnabled) {
				loginSetting.descEl.createSpan({
					text: i18n.t('settings.ssoStatus.webViewerWarning'),
					cls: ':uno: text-[var(--text-warning)]',
				})
			}
		}
	}

	private displayCheckConnection() {
		const isS3 = isS3Storage(this.plugin.settings)
		const successMessage = isS3
			? i18n.t('settings.checkConnection.s3Success')
			: i18n.t('settings.checkConnection.success')
		const failureMessage = isS3
			? i18n.t('settings.checkConnection.s3Failure')
			: i18n.t('settings.checkConnection.failure')

		new Setting(this.containerEl)
			.setName(i18n.t('settings.checkConnection.name'))
			.setDesc(i18n.t('settings.checkConnection.desc'))
			.addButton((button) => {
				button
					.setButtonText(i18n.t('settings.checkConnection.name'))
					.onClick(async (e) => {
						const buttonEl = e.target as HTMLElement
						addClassTokens(
							buttonEl,
							':uno: connection-button',
							':uno: loading',
							':uno: opacity-50',
							':uno: pointer-events-none',
						)
						removeClassTokens(buttonEl, ':uno: success', ':uno: error')
						buttonEl.textContent = i18n.t('settings.checkConnection.name')
						try {
							const { success, error } =
								await this.plugin.sync.webdav.checkWebDAVConnection()
							removeClassTokens(
								buttonEl,
								':uno: loading',
								':uno: opacity-50',
								':uno: pointer-events-none',
							)
							if (success) {
								addClassTokens(buttonEl, ':uno: success')
								buttonEl.textContent = i18n.t(
									'settings.checkConnection.successButton',
								)
								new Notice(successMessage)
							} else if (error && is503Error(error)) {
								addClassTokens(buttonEl, ':uno: error')
								buttonEl.textContent = i18n.t('sync.error.requestsTooFrequent')
								new Notice(i18n.t('sync.error.requestsTooFrequent'))
							} else {
								addClassTokens(buttonEl, ':uno: error')
								buttonEl.textContent = i18n.t(
									'settings.checkConnection.failureButton',
								)
								new Notice(failureMessage)
							}
						} catch {
							removeClassTokens(
								buttonEl,
								':uno: loading',
								':uno: opacity-50',
								':uno: pointer-events-none',
							)
							addClassTokens(buttonEl, ':uno: error')
							buttonEl.textContent = i18n.t(
								'settings.checkConnection.failureButton',
							)
							new Notice(failureMessage)
						}
					})
			})
	}
}
