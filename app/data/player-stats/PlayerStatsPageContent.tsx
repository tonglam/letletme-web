import PlayerStatsClient from '@/app/data/player-stats/PlayerStatsClient'

import { PlayerStatsUnavailable } from '@/app/data/player-stats/PlayerStatsUnavailable'
import {
	PlayerStatsPersonalSeedCommit,
	PlayerStatsPersonalSeedProvider
} from '@/app/data/player-stats/PlayerStatsPersonalSeedContext'
import { parsePlayerStatsPlayerId } from '@/app/data/player-stats/_lib/player-stats-url'
import PageShell from '@/components/layout/PageShell'
import { GameweekBadge } from '@/components/stats/GameweekBadge'
import { StatsPageHeader } from '@/components/stats/StatsSurfaces'
import { getPageLocale, getPageMetadata, type LocaleParams } from '@/i18n/page'
import {
	loadPlayerStatsBootstrap,
	loadPlayerStatsPersonalSeed,
	loadPlayerStatsPublicSeed,
	type PlayerStatsPersonalSeed
} from '@/lib/player-stats-seed'
import { playerStatsDeskResponseFromResult } from '@/lib/player-stats-desk'
import { loadPlayerStatsDesk } from '@/lib/player-stats-desk-server'
import { GraphQLRequestError } from '@/lib/graphql-client'
import { createPerformanceCorrelationId } from '@/lib/analytics/performance-correlation'
import { RequestTiming } from '@/lib/request-timing'
import { getTranslations } from 'next-intl/server'
import { Suspense } from 'react'

export type PlayerStatsPageProps = {
	params: LocaleParams
	searchParams: Promise<{ p1?: string; p2?: string }>
}

export async function playerStatsMetadata({ params }: Pick<PlayerStatsPageProps, 'params'>) {
	const { locale } = await getPageLocale(params)
	return getPageMetadata({
		locale,
		pathname: '/explore/player-stats',
		titleKey: 'playerStatsTitle',
		descriptionKey: 'playerStatsDescription'
	})
}

async function PersonalSeedStream({
	seedPromise
}: {
	seedPromise: Promise<PlayerStatsPersonalSeed | null>
}) {
	return <PlayerStatsPersonalSeedCommit seed={await seedPromise} />
}

export async function renderPlayerStatsPage(
	{ params, searchParams }: PlayerStatsPageProps,
	publicDocument = false
) {
	const { locale } = await getPageLocale(params)
	const timing = new RequestTiming()
	const navigationId = publicDocument ? undefined : createPerformanceCorrelationId('nav')
	const bootstrapPromise = loadPlayerStatsBootstrap(timing)
	const translationPromise = timing.measure('translation', () =>
		getTranslations('PlayerStats')
	)
	const noScriptTranslationPromise = getTranslations('NoScript')
	const bootstrapResultPromise = bootstrapPromise.then(
		value => ({ ok: true as const, value }),
		error => ({ ok: false as const, error })
	)
	const [sp, bootstrapResult, t, noScript] = await Promise.all([
		searchParams,
		bootstrapResultPromise,
		translationPromise,
		noScriptTranslationPromise
	])
	if (!bootstrapResult.ok) {
		if (!(bootstrapResult.error instanceof GraphQLRequestError)) {
			throw bootstrapResult.error
		}
		// An unsuccessful regeneration must retain the last successful document.
		if (publicDocument) throw bootstrapResult.error
		console.error('[player-stats] bootstrap unavailable:', {
			code: bootstrapResult.error.code,
			status: bootstrapResult.error.status
		})
		return (
			<PageShell>
				<div className="container mx-auto max-w-6xl px-4 py-8">
					<StatsPageHeader title={t('title')} />
					<p className="-mt-4 mb-6 max-w-2xl text-sm leading-6 text-muted-foreground">
						{t('pageIntro')}
					</p>
					<PlayerStatsUnavailable />
				</div>
			</PageShell>
		)
	}
	const bootstrap = bootstrapResult.value
	const initialP1 = parsePlayerStatsPlayerId(sp.p1)
	const parsedP2 = parsePlayerStatsPlayerId(sp.p2)
	const initialP2 =
		initialP1 != null && parsedP2 != null && parsedP2 !== initialP1
			? parsedP2
			: null

	const directorySeed = bootstrap.directorySeed
	const initialPlayerIds = { p1: initialP1, p2: initialP2 }
	const initialDeskSeedPromise =
		initialP1 == null
			? Promise.resolve(null)
			: timing
					.measure('desk', () =>
						loadPlayerStatsDesk(
							[initialP1, ...(initialP2 == null ? [] : [initialP2])],
							directorySeed.anchorGw,
							5,
							'overview'
						)
					)
					.then(result =>
						result.outcome === 'failed'
							? null
							: playerStatsDeskResponseFromResult(result)
					)
					.catch(error => {
						console.error('[player-stats] initial desk failed:', error)
						return null
					})
	console.info('[player-stats-loader]', {
		locale,
		navigationId,
		phase: 'public-ready',
		eventRevision: bootstrap.context.revision,
		durationMs: Number(timing.elapsedMs().toFixed(2)),
		stages: timing.snapshot()
	})
	// Schedule personal work after the public directory resolves. It does not
	// block the independently streamed public detail seed.
	const seedLoader = publicDocument ? loadPlayerStatsPublicSeed : loadPlayerStatsPersonalSeed
	const personalSeedPromise = seedLoader(Promise.resolve(bootstrap), undefined, timing).catch(error => {
		if (publicDocument) throw error
		console.error('[player-stats] personal seed failed:', error)
		return null
	})
	if (!publicDocument) void personalSeedPromise.then(() => {
		console.info('[player-stats-loader]', {
			locale,
			navigationId,
			phase: 'stream-ready',
			eventRevision: bootstrap.context.revision,
			durationMs: Number(timing.elapsedMs().toFixed(2)),
			stages: timing.snapshot()
		})
	})

	return (
		<PageShell>
			<div className="container mx-auto max-w-6xl px-4 py-8">
				<StatsPageHeader
					title={t('title')}
					badge={
						<GameweekBadge
							gameweek={directorySeed.anchorGw}
							label={
								directorySeed.seasonStatsStatus === 'PRESEASON'
									? t('preseasonLabel')
									: undefined
							}
						/>
					}
				/>
				<p className="-mt-4 mb-6 max-w-2xl text-sm leading-6 text-muted-foreground">
					{t('pageIntro')}
				</p>

				<PlayerStatsPersonalSeedProvider>
					<PlayerStatsClient key={navigationId}
						directorySeed={directorySeed}
						initialPlayerIds={initialPlayerIds}
						initialDeskSeedPromise={initialDeskSeedPromise}
						navigationId={navigationId}
						noScriptHint={noScript('playerStatsHint')}
					/>
					<Suspense fallback={null}>
						<PersonalSeedStream seedPromise={personalSeedPromise} />
					</Suspense>
				</PlayerStatsPersonalSeedProvider>
			</div>
		</PageShell>
	)
}
