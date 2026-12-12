import { routing } from '@/i18n/routing'
import {
	getLocaleFromInternalPathname,
	isAppLocale,
	LANGUAGE_COOKIE,
	localizePathname,
	stripLocaleFromPathname
} from '@/i18n/routing'
import { getAuthorizationSession } from '@/lib/auth'
import { renderMaintenanceDocument } from '@/lib/maintenance-document'
import {
	agentMaintenanceError,
	isMaintenanceAgentApi,
	isMaintenanceDataApi,
	MAINTENANCE_MESSAGE,
	readMaintenanceConfig
} from '@/lib/maintenance'
import {
	hasInvalidTournamentId,
	isProtectedApi,
	isProtectedPage,
	requiresVerifiedEntry
} from '@/lib/route-protection'
import { hasSessionCookieHintInHeaders } from '@/lib/session-cookie-hint'
import {
	COMPETITION_SESSION_HANDOFF_HEADER,
	COMPETITION_SESSION_PATH_HEADER,
	createCompetitionSessionHandoff
} from '@/lib/competition-session-handoff'
import createMiddleware from 'next-intl/middleware'
import { type NextRequest, NextResponse } from 'next/server'
import { RequestTiming, resolveRequestId } from '@/lib/request-timing'
import { withAuthDatabaseTiming } from '@/lib/auth-database-timing'
import { CAPACITY_RUN_HEADER, markAuthenticatedCapacitySession } from '@/lib/capacity-run'

const handleI18nRouting = createMiddleware(routing)
const DEFAULT_LOCALE_PREFIX = `/${routing.defaultLocale}`
const PUBLIC_PLAYER_STATS_PREFIX = '/public-player-stats'
function copyCookies(from: NextResponse, to: NextResponse) {
	for (const cookie of from.cookies.getAll()) {
		to.cookies.set(cookie)
	}
	return to
}

function withDocumentCacheHeaders(
	req: NextRequest,
	response: NextResponse,
	privateDocument = false
) {
	const acceptsHtml = req.headers.get('accept')?.includes('text/html') ?? false
	if ((req.method === 'GET' || req.method === 'HEAD') && acceptsHtml) {
		// Cloudflare must not rewrite Next.js streaming or hydration scripts.
		response.headers.set(
			'Cache-Control',
			privateDocument
				? 'private, no-store, no-transform'
				: 'public, max-age=0, must-revalidate, no-transform'
		)
	}
	return response
}

function withMaintenanceHeaders(
	response: NextResponse,
	retryAfterSeconds: number
) {
	response.headers.set('Cache-Control', 'private, no-store, no-transform')
	response.headers.set('Retry-After', String(retryAfterSeconds))
	response.headers.set('X-Robots-Tag', 'noindex, nofollow')
	return response
}

function withAuthenticatedCapacityMarker(
	req: NextRequest,
	response: NextResponse
) {
	const secret = process.env.BACKEND_PROXY_SECRET?.trim()
	if (secret) {
		markAuthenticatedCapacitySession(req.headers, response.headers, secret)
	}
	return response
}

function invalidRouteResponse(
	req: NextRequest,
	locale: string,
	i18nResponse: NextResponse
) {
	const url = req.nextUrl.clone()
	url.pathname = `/${locale}/route-not-found`
	url.search = ''
	return copyCookies(
		i18nResponse,
		withDocumentCacheHeaders(
			req,
			NextResponse.rewrite(url),
			hasSessionCookieHintInHeaders(req.headers)
		)
	)
}

function maintenanceApiResponse(retryAfterSeconds: number) {
	return withMaintenanceHeaders(
		NextResponse.json(
			{
				error: MAINTENANCE_MESSAGE,
				code: 'MAINTENANCE_MODE',
				retryAfterSeconds,
				errors: [
					{
						message: MAINTENANCE_MESSAGE,
						extensions: { code: 'MAINTENANCE_MODE' }
					}
				]
			},
			{ status: 503 }
		),
		retryAfterSeconds
	)
}

function maintenanceAgentApiResponse(
	req: NextRequest,
	retryAfterSeconds: number
) {
	const requestId = resolveRequestId(req.headers.get('x-request-id'))
	const response = NextResponse.json(agentMaintenanceError(requestId), {
		status: 503
	})
	response.headers.set('X-Content-Type-Options', 'nosniff')
	response.headers.set('X-Request-Id', requestId)
	return withMaintenanceHeaders(response, retryAfterSeconds)
}

function maintenanceDocumentResponse(
	req: NextRequest,
	locale: string,
	i18nResponse: NextResponse,
	retryAfterSeconds: number
) {
	const response = new NextResponse(
		req.method === 'HEAD'
			? null
			: renderMaintenanceDocument(locale, retryAfterSeconds),
		{
			status: 503,
			headers: {
				'Content-Language': locale,
				'Content-Type': 'text/html; charset=utf-8'
			}
		}
	)
	return copyCookies(
		i18nResponse,
		withMaintenanceHeaders(response, retryAfterSeconds)
	)
}

export async function proxy(req: NextRequest) {
	const requestedPathname = req.nextUrl.pathname
	if (
		requestedPathname === PUBLIC_PLAYER_STATS_PREFIX ||
		requestedPathname.startsWith(`${PUBLIC_PLAYER_STATS_PREFIX}/`)
	) {
		return new NextResponse(null, {
			status: 404,
			headers: { 'Cache-Control': 'no-store' }
		})
	}
	const maintenance = readMaintenanceConfig()
	if (requestedPathname === '/healthz') return NextResponse.next()

	// APIs and machine-facing integrations stay unprefixed and outside locale routing.
	if (requestedPathname.startsWith('/api/')) {
		if (maintenance.enabled && isMaintenanceDataApi(requestedPathname)) {
			if (isMaintenanceAgentApi(requestedPathname)) {
				return maintenanceAgentApiResponse(req, maintenance.retryAfterSeconds)
			}
			return maintenanceApiResponse(maintenance.retryAfterSeconds)
		}
		if (!isProtectedApi(requestedPathname)) return NextResponse.next()

		const authTiming = requestedPathname.startsWith('/api/live/competitions/') ? new RequestTiming() : null
		let session: Awaited<ReturnType<typeof getAuthorizationSession>>
		try {
			session = authTiming
				? await authTiming.measure('fresh-session', () =>
					withAuthDatabaseTiming(
						() => authTiming.start('database-adapter'),
						() => getAuthorizationSession(req.headers)
					)
				)
				: await getAuthorizationSession(req.headers)
		} finally {
			if (authTiming) console.info('[proxy-auth]', {
				scope: 'live-competition-api',
				region: process.env.VERCEL_REGION ?? null,
				durationMs: Number(authTiming.elapsedMs().toFixed(2)),
				stages: authTiming.snapshot()
			})
		}
		if (!session) {
			return NextResponse.json({ error: 'Unauthenticated' }, { status: 401 })
		}
		if (
			requestedPathname.startsWith('/api/tournaments') ||
			requestedPathname.startsWith('/api/live/competitions') ||
			requestedPathname.startsWith('/api/competitions')
		) {
			const requestHeaders = new Headers(req.headers)
			requestHeaders.delete(COMPETITION_SESSION_HANDOFF_HEADER)
			requestHeaders.delete(COMPETITION_SESSION_PATH_HEADER)
			const handoff = createCompetitionSessionHandoff(
				session,
				requestedPathname,
				req.headers.get('cookie')
			)
			if (handoff)
				requestHeaders.set(COMPETITION_SESSION_HANDOFF_HEADER, handoff)
			requestHeaders.set(COMPETITION_SESSION_PATH_HEADER, requestedPathname)
			return NextResponse.next({ request: { headers: requestHeaders } })
		}
		return session
			? NextResponse.next()
			: NextResponse.json({ error: 'Unauthenticated' }, { status: 401 })
	}

	// The old id-only alias is a redirect boundary, not a second rendered page.
	const legacyMatch = requestedPathname.match(
		/^\/((?:[a-z]{2}(?:-[A-Z]{2})?)\/)?competitions\/([1-9]\d*)\/?$/
	)
	if (legacyMatch && Number.isSafeInteger(Number(legacyMatch[2]))) {
		const cookieLocale = req.cookies.get(LANGUAGE_COOKIE.name)?.value
		const locale =
			legacyMatch[1]?.replace(/\/$/, '') ||
			(isAppLocale(cookieLocale) ? cookieLocale : routing.defaultLocale)
		const url = req.nextUrl.clone()
		url.pathname = `/${locale}/live/competitions/${legacyMatch[2]}`
		return NextResponse.redirect(url, 308)
	}

	const isDefaultLocalePath =
		requestedPathname === DEFAULT_LOCALE_PREFIX ||
		requestedPathname.startsWith(`${DEFAULT_LOCALE_PREFIX}/`)
	let i18nResponse: NextResponse
	if (isDefaultLocalePath) {
		const requestHeaders = new Headers(req.headers)
		requestHeaders.set('x-next-intl-locale', routing.defaultLocale)
		i18nResponse = NextResponse.next({ request: { headers: requestHeaders } })
	} else {
		i18nResponse = handleI18nRouting(req)
		if (i18nResponse.headers.has('location')) return i18nResponse
	}
	const internalUrl = new URL(
		i18nResponse.headers.get('x-middleware-rewrite') ?? req.url
	)
	const locale = getLocaleFromInternalPathname(internalUrl.pathname)
	const pathname = stripLocaleFromPathname(internalUrl.pathname)
	if (hasInvalidTournamentId(pathname)) {
		return invalidRouteResponse(req, locale, i18nResponse)
	}
	if (maintenance.enabled) {
		return maintenanceDocumentResponse(
			req,
			locale,
			i18nResponse,
			maintenance.retryAfterSeconds
		)
	}
	const developmentMyFplMock =
		process.env.NODE_ENV !== 'production' &&
		pathname === '/my-fpl/team' &&
		req.nextUrl.searchParams.get('mock') === '1'
	if (developmentMyFplMock) {
		return withDocumentCacheHeaders(req, i18nResponse, false)
	}
	const protectedPage = isProtectedPage(pathname)

	if (!protectedPage) {
		// A public route can still stream user-specific content. The cookie remains
		// only a presentation hint here; auth is re-verified inside the page.
		const hasSessionCookie = hasSessionCookieHintInHeaders(req.headers)
		const playerStatsCacheEnabled =
			pathname === '/explore/player-stats' &&
			(process.env.VERCEL === '1' || process.env.LETLETME_ORIGIN === 'vercel')
		if (
			playerStatsCacheEnabled &&
			(req.method === 'GET' || req.method === 'HEAD') &&
			!req.nextUrl.search &&
			!hasSessionCookie &&
			!req.headers.has('authorization') &&
			!req.headers.has(CAPACITY_RUN_HEADER) &&
			!req.headers.has('rsc') &&
			!req.headers.has('next-router-state-tree') &&
			!req.headers.has('next-router-prefetch') &&
			!req.headers.has('next-router-segment-prefetch') &&
			!req.headers.has('next-action') &&
			(req.headers.get('accept')?.includes('text/html') ?? false) &&
			i18nResponse.cookies.getAll().length === 0
		) {
			const url = req.nextUrl.clone()
			url.pathname = `${PUBLIC_PLAYER_STATS_PREFIX}/${locale}`
			// Leave cache policy to the ISR route. Requests with identity or a
			// search parameter never resolve to this prerender key.
			return NextResponse.rewrite(url)
		}
		return withDocumentCacheHeaders(
			req,
			i18nResponse,
			hasSessionCookie || playerStatsCacheEnabled
		)
	}

	// Protected routes must observe entry verification and revocation immediately,
	// rather than trusting the five-minute session cookie cache.
	const authTimingScope = pathname === '/live/competitions'
		? 'live-competition-page'
		: pathname === '/live/points' ? 'live-points-page' : null
	const authTiming = authTimingScope ? new RequestTiming() : null
	let session: Awaited<ReturnType<typeof getAuthorizationSession>>
	try {
		session = authTiming
			? await authTiming.measure('fresh-session', () =>
				withAuthDatabaseTiming(
					() => authTiming.start('database-adapter'),
					() => getAuthorizationSession(req.headers)
				)
			)
			: await getAuthorizationSession(req.headers)
	} finally {
		if (authTiming) console.info('[proxy-auth]', {
			scope: authTimingScope,
			region: process.env.VERCEL_REGION ?? null,
			durationMs: Number(authTiming.elapsedMs().toFixed(2)),
			stages: authTiming.snapshot()
		})
	}

	if (!session) {
		const url = req.nextUrl.clone()
		url.pathname = localizePathname('/auth/login', locale)
		url.search = ''
		url.searchParams.set('next', `${requestedPathname}${req.nextUrl.search}`)
		return copyCookies(i18nResponse, NextResponse.redirect(url))
	}
	if (!session.user.fplEntryVerifiedAt && requiresVerifiedEntry(pathname)) {
		const url = req.nextUrl.clone()
		url.pathname = localizePathname('/onboarding/bind-entry', locale)
		url.search = ''
		url.searchParams.set('next', `${requestedPathname}${req.nextUrl.search}`)
		return copyCookies(i18nResponse, NextResponse.redirect(url))
	}

	const requestHeaders = new Headers(req.headers)
	requestHeaders.delete(COMPETITION_SESSION_HANDOFF_HEADER)
	requestHeaders.delete(COMPETITION_SESSION_PATH_HEADER)
	if (
		pathname.startsWith('/competitions') ||
		pathname.startsWith('/live/competitions')
	) {
		const handoff = createCompetitionSessionHandoff(
			session,
			pathname,
			req.headers.get('cookie')
		)
		if (handoff) requestHeaders.set(COMPETITION_SESSION_HANDOFF_HEADER, handoff)
		requestHeaders.set(COMPETITION_SESSION_PATH_HEADER, pathname)
		// The i18n middleware's locale is carried as a request override. Rebuild
		// that override on the handoff response so localized protected routes do
		// not fall back to the default locale after the session lookup.
		requestHeaders.set('x-next-intl-locale', locale)
		const handedOff = NextResponse.next({
			request: { headers: requestHeaders }
		})
		for (const header of ['x-middleware-rewrite', 'x-next-intl-locale']) {
			const value = i18nResponse.headers.get(header)
			if (value) handedOff.headers.set(header, value)
		}
		return withAuthenticatedCapacityMarker(
			req,
			copyCookies(
				i18nResponse,
				withDocumentCacheHeaders(req, handedOff, true)
			)
		)
	}

	return withAuthenticatedCapacityMarker(
		req,
		withDocumentCacheHeaders(req, i18nResponse, true)
	)
}

export const config = {
	// Run on all routes except Next.js internals and static files.
	matcher: [
		'/((?!_next/static|_next/image|favicon\\.ico|.*\\..*).*)',
		// Entry IDs are validated by the page, including dotted invalid input.
		// Keep locale routing active so its not-found response uses the URL locale.
		'/live/points/:id',
		'/en/live/points/:id',
		'/zh-CN/live/points/:id'
	]
}
