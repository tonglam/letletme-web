import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { NextIntlClientProvider } from 'next-intl'
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AppToaster } from '../components/feedback/AppToaster'

describe('persistent toast boundary', () => {
	it('renders the same notification region for a prerender and its public URL', () => {
		const publicPath = '/explore/player-stats'
		for (const locale of ['en', 'zh-CN'] as const) {
			const render = (pathname: string, path?: string) => {
				const intl: ComponentProps<typeof NextIntlClientProvider> = {
					locale, messages: {}, timeZone: 'UTC',
					children: createElement(AppToaster, { publicPath: path })
				}
				return renderToStaticMarkup(createElement(
					PathnameContext.Provider,
					{ value: pathname },
					createElement(NextIntlClientProvider, intl)
				))
			}
			const browser = render(`/${locale}${publicPath}`)
			assert.match(browser, /aria-live="polite"/)
			assert.equal(render(`/public-player-stats/${locale}`, publicPath), browser)
			assert.equal(render(`/${locale}/auth/login`), '')
		}
	})

	it('activates the persistent toaster for every notification route family', () => {
		const toaster = readFileSync('components/feedback/AppToaster.tsx', 'utf8')
		for (const route of [
			'/competitions',
			'/explore',
			'/live',
			'/my-fpl',
			'/onboarding',
			'/profile'
		]) {
			assert.match(toaster, new RegExp(`'${route}'`))
		}
		assert.match(toaster, /pathname === '\/'/)
		assert.match(toaster, /if \(routeEmitsToasts\) setActivated\(true\)/)
		assert.doesNotMatch(toaster, /setActivated\(false\)/)
	})

	it('mounts Sonner synchronously after activation to preserve immediate feedback', () => {
		const toaster = readFileSync('components/feedback/AppToaster.tsx', 'utf8')
		const localeLayout = readFileSync('components/layout/LocaleDocument.tsx', 'utf8')
		assert.match(localeLayout, /<AppToaster publicPath=\{publicPath\} \/>/)
		assert.match(toaster, /if \(!activated\) return null/)
		assert.match(toaster, /import \{ Toaster \} from 'sonner'/)
		assert.doesNotMatch(toaster, /lazy\(|<Suspense/)
	})
})
