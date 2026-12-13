'use client'

import type {
	EntryEventResult,
	EntryGameweekTransfers,
	EntryHistoryItem,
	EntrySeasonHistoryItem
} from '@/lib/graphql/operations/entries'
import type {
	MyFplManagerReview,
	MyFplReviewState,
	MyFplSnapshotMeta
} from '@/lib/graphql/operations/my-fpl'
import { useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import { identityFromMyFplEntry } from '../_lib/manager-review-projection'
import {
	buildSeasonLogs,
	buildSeasonOverallSnapshot,
	getEntryEventResultCached,
	getEntryHistoryCached,
	getTransferHistoryCached,
	hydrateTeamStatsSessionCache,
	identityFromEventResult,
	mapApiDataToTeamStats,
	peekEntryEventResult,
	peekEntryGameweekState,
	peekEntryHistory,
	peekEntryHistoryState,
	peekEntrySnapshotMeta,
	peekManagerReview,
	peekManagerReviewState,
	peekTransferHistory,
	peekTransferHistoryState,
	reviewRevisionForGameweek,
	seedTransferHistoryCache,
	isSnapshotRequestSuperseded,
	type SeasonIdentity,
	type TeamSeasonLogs,
	type TeamSeasonOverallSnapshot,
	type TeamStatsViewModel
} from '../_lib/team-stats-model'

export type InitialEntryHistory = {
	results: EntryHistoryItem[]
	history: EntrySeasonHistoryItem[]
} | null

export type InitialEntryIdentity = SeasonIdentity | null

interface UseTeamStatsOptions {
	entryId: number
	currentGameweek: number
	initialSelectedGameweek?: number
	/** Gameweek tab active → load entryEventResult(selected). */
	loadGameweekData: boolean
	initialEntryEventResult: EntryEventResult | null
	initialEntryGameweekState?: MyFplReviewState
	initialReviewState?: MyFplReviewState
	initialPastSeasonsState?: MyFplReviewState
	initialEntryHistory?: InitialEntryHistory
	initialEntryIdentity?: InitialEntryIdentity
	/** null = deferred client fetch; array = already complete */
	initialEntryTransfers?: EntryGameweekTransfers[] | null
	initialEntryTransfersState?: MyFplReviewState
	initialManagerReview: MyFplManagerReview | null
	initialError: string | null
	initialRequestComplete: boolean
	preseason: boolean
	initialSnapshotMeta: MyFplSnapshotMeta | null
}

/**
 * Session cache (Map in team-stats-model) is the source of truth for fetched
 * payloads. React state is the view projection only.
 *
 * Load paths:
 * - season critical: one manager-review snapshot containing history,
 *   decisions, rules, holdings, and transfers
 * - gameweek: on demand, pinned to the same snapshot revision
 */
export function useTeamStats({
	entryId,
	currentGameweek: initialCurrentGameweek,
	initialSelectedGameweek,
	loadGameweekData,
	initialEntryEventResult,
	initialEntryGameweekState,
	initialReviewState = 'EMPTY',
	initialPastSeasonsState,
	initialEntryHistory = null,
	initialEntryIdentity = null,
	initialEntryTransfers = null,
	initialEntryTransfersState,
	initialManagerReview,
	initialError,
	initialRequestComplete,
	preseason,
	initialSnapshotMeta
}: UseTeamStatsOptions) {
	const t = useTranslations('TeamStats')
	const [currentGameweek, setCurrentGameweek] = useState(initialCurrentGameweek)
	const [reviewState, setReviewState] =
		useState<MyFplReviewState>(initialReviewState)
	const [managerReview, setManagerReview] = useState<MyFplManagerReview | null>(
		initialManagerReview
	)
	const [selectedGameweek, setSelectedGameweek] = useState(
		initialSelectedGameweek && initialSelectedGameweek > 0
			? initialSelectedGameweek
			: initialCurrentGameweek
	)
	const snapshotRevisionRef = useRef<string | null>(
		initialSnapshotMeta?.revision ?? null
	)
	const [snapshotMeta, setSnapshotMeta] = useState<MyFplSnapshotMeta | null>(
		initialSnapshotMeta
	)

	const seedGw =
		initialSelectedGameweek && initialSelectedGameweek > 0
			? initialSelectedGameweek
			: initialCurrentGameweek

	const historyResults0 = initialEntryHistory?.results ?? []
	const seasonHistory0 = initialEntryHistory?.history ?? []
	const transfers0 = initialEntryTransfers ?? []
	const transfersSeeded = initialEntryTransfers !== null

	const identity0: SeasonIdentity | null =
		initialEntryIdentity ??
		(initialEntryEventResult
			? identityFromEventResult(initialEntryEventResult)
			: null)

	// Hydrate the session cache once after mount so render stays pure.
	const didHydrateRef = useRef(false)

	const [teamStats, setTeamStats] = useState<TeamStatsViewModel | null>(() =>
		initialEntryEventResult
			? mapApiDataToTeamStats(
					initialEntryEventResult,
					historyResults0,
					seasonHistory0,
					transfers0
				)
			: null
	)
	const [seasonOverall, setSeasonOverall] =
		useState<TeamSeasonOverallSnapshot | null>(() =>
			identity0
				? buildSeasonOverallSnapshot(identity0, historyResults0, { preseason })
				: null
		)
	const [seasonLogs, setSeasonLogs] = useState<TeamSeasonLogs | null>(() => {
		if (
			historyResults0.length > 0 ||
			seasonHistory0.length > 0 ||
			transfers0.length > 0
		) {
			return buildSeasonLogs(historyResults0, seasonHistory0, transfers0)
		}
		return null
	})

	const [isLoading, setIsLoading] = useState(false)
	const [historyRetryNonce, setHistoryRetryNonce] = useState(0)
	const [pastSeasonsState, setPastSeasonsState] = useState<
		MyFplReviewState | undefined
	>(initialPastSeasonsState)
	const [isTransfersLoading, setIsTransfersLoading] = useState(
		() => !transfersSeeded && peekTransferHistory(entryId) === undefined
	)
	const [transferState, setTransferState] = useState<
		MyFplReviewState | undefined
	>(initialEntryTransfersState ?? (transfersSeeded ? 'READY' : undefined))
	const [transferRetryNonce, setTransferRetryNonce] = useState(0)
	const [baseError, setBaseError] = useState<string | null>(
		initialError ??
			(initialEntryTransfersState === 'UNAVAILABLE'
				? t('transferDetailsUnavailable')
				: null)
	)
	const [gameweekError, setGameweekError] = useState<string | null>(null)
	const [gameweekState, setGameweekState] = useState<
		MyFplReviewState | undefined
	>(
		initialEntryGameweekState ?? (initialEntryEventResult ? 'READY' : undefined)
	)
	const [gameweekRetryNonce, setGameweekRetryNonce] = useState(0)
	const [emptyStateMessage, setEmptyStateMessage] = useState<string | null>(
		null
	)

	const identityRef = useRef<SeasonIdentity | null>(identity0)
	const gwRequestIdRef = useRef(0)

	useEffect(() => {
		if (didHydrateRef.current || !initialRequestComplete) return
		didHydrateRef.current = true
		hydrateTeamStatsSessionCache({
			entryId,
			seedGw,
			currentGameweek: initialCurrentGameweek,
			reviewState: initialReviewState,
			history: initialEntryHistory,
			historyState: initialPastSeasonsState,
			event: initialEntryEventResult,
			eventState: initialEntryGameweekState,
			transfers: initialEntryTransfers,
			transfersState: initialEntryTransfersState,
			review: initialManagerReview,
			snapshotMeta: initialSnapshotMeta
		})
	}, [
		entryId,
		initialEntryEventResult,
		initialEntryGameweekState,
		initialPastSeasonsState,
		initialEntryHistory,
		initialEntryIdentity,
		initialReviewState,
		initialEntryTransfers,
		initialEntryTransfersState,
		initialManagerReview,
		initialCurrentGameweek,
		initialRequestComplete,
		seedGw,
		initialSnapshotMeta
	])

	const rebuildSeasonLogs = (
		history: NonNullable<InitialEntryHistory>,
		transfers: EntryGameweekTransfers[]
	) => {
		setSeasonLogs(buildSeasonLogs(history.results, history.history, transfers))
	}

	// Manager-review fallback if SSR missed (session cache empty)
	useEffect(() => {
		let cancelled = false
		let retryTimer: number | undefined
		const retryWhenVisible = () => {
			if (cancelled) return
			if (document.visibilityState !== 'visible') {
				document.addEventListener('visibilitychange', retryWhenVisible)
				return
			}
			document.removeEventListener('visibilitychange', retryWhenVisible)
			setHistoryRetryNonce(value => value + 1)
		}
		const scheduleRetry = () => {
			if (retryTimer !== undefined) return
			retryTimer = window.setTimeout(retryWhenVisible, 10_000)
		}
		const cancelRetry = () => {
			cancelled = true
			if (retryTimer !== undefined) window.clearTimeout(retryTimer)
			document.removeEventListener('visibilitychange', retryWhenVisible)
		}
		const cachedReviewState = peekManagerReviewState(entryId)
		const cachedHistoryState = peekEntryHistoryState(entryId)
		// Pending history can expire at the same instant as its retry timer.
		const forceHistoryFetch =
			historyRetryNonce > 0 &&
			(cachedReviewState === 'PENDING' || cachedHistoryState === 'PENDING' ||
				cachedHistoryState === undefined)
		const cachedHistory = forceHistoryFetch
			? undefined
			: peekEntryHistory(entryId)
		if (cachedHistory !== undefined && !forceHistoryFetch) {
			if (cachedReviewState) setReviewState(cachedReviewState)
			const cachedState = cachedHistoryState
			if (cachedState) setPastSeasonsState(cachedState)
			if (cachedReviewState === 'PENDING' || cachedState === 'PENDING')
				scheduleRetry()
			return cancelRetry
		}
		void (async () => {
			try {
				const history = await getEntryHistoryCached(entryId, {
					force: forceHistoryFetch,
					snapshotRevision: snapshotRevisionRef.current
				})
				if (cancelled || !history) return
				const nextSnapshotMeta = peekEntrySnapshotMeta(entryId) ?? null
				if (nextSnapshotMeta?.revision) {
					snapshotRevisionRef.current = nextSnapshotMeta.revision
				}
				setSnapshotMeta(nextSnapshotMeta)
				const nextReviewState = peekManagerReviewState(entryId)
				if (nextReviewState) setReviewState(nextReviewState)
				const nextReview = peekManagerReview(entryId)
				setManagerReview(nextReview ?? null)
				const nextPastSeasonsState = peekEntryHistoryState(entryId)
				if (nextPastSeasonsState) {
					setPastSeasonsState(nextPastSeasonsState)
				}
				if (nextReviewState === 'PENDING' || nextPastSeasonsState === 'PENDING')
					scheduleRetry()
				if (nextReviewState === 'PENDING') return
				if (nextReview?.state === 'READY' && nextReview.entry?.id === entryId) {
					identityRef.current = identityFromMyFplEntry(nextReview.entry)
				}
				if (initialCurrentGameweek <= 0) {
					setCurrentGameweek(
						history.results.reduce(
							(maxEventId, item) => Math.max(maxEventId, item.eventId),
							1
						)
					)
				}
				const transfers = peekTransferHistory(entryId) ?? []
				rebuildSeasonLogs(history, transfers)
				if (identityRef.current) {
					setSeasonOverall(
						buildSeasonOverallSnapshot(identityRef.current, history.results, {
							preseason
						})
					)
				}
			} catch (e) {
				if (isSnapshotRequestSuperseded(e)) return
				console.error('[team stats] history load failed:', e)
				if (!cancelled) setBaseError(t('loadFailed'))
			}
		})()
		return cancelRetry
	}, [
		entryId,
		historyRetryNonce,
		initialCurrentGameweek,
		preseason,
		snapshotMeta?.revision,
		t
	])

	// Deferred transfers — once per entry unless already in session cache
	useEffect(() => {
		const cachedTransfers = peekTransferHistory(entryId)
		if (cachedTransfers !== undefined) {
			setTransferState(peekTransferHistoryState(entryId) ?? 'READY')
			setIsTransfersLoading(false)
			return
		}
		let cancelled = false
		let pending = false
		let retryTimer: number | undefined
		const loadTransfers = async () => {
			setIsTransfersLoading(true)
			try {
				const transfers = await getTransferHistoryCached(entryId, {
					snapshotRevision: snapshotRevisionRef.current
				})
				if (cancelled) return
				const nextSnapshotMeta = peekEntrySnapshotMeta(entryId) ?? null
				if (nextSnapshotMeta?.revision) {
					snapshotRevisionRef.current = nextSnapshotMeta.revision
				}
				setSnapshotMeta(nextSnapshotMeta)
				setManagerReview(peekManagerReview(entryId) ?? null)
				const state = peekTransferHistoryState(entryId) ?? 'READY'
				setTransferState(state)
				if (state === 'PENDING') {
					pending = true
					retryTimer = window.setTimeout(() => {
						if (!cancelled) setTransferRetryNonce(value => value + 1)
					}, 10_000)
					return
				}
				if (state === 'UNAVAILABLE') {
					setBaseError(prev => prev ?? t('transferDetailsUnavailable'))
				}
				const history = peekEntryHistory(entryId)
				if (history) rebuildSeasonLogs(history, transfers)
			} catch (transferError) {
				if (isSnapshotRequestSuperseded(transferError)) return
				console.warn(
					'[team stats] transfers deferred load failed:',
					transferError
				)
				if (!cancelled) {
					// Mark empty so we do not retry forever this session
					seedTransferHistoryCache(entryId, [], 'UNAVAILABLE')
					setTransferState('UNAVAILABLE')
					setBaseError(prev => prev ?? t('transferDetailsUnavailable'))
				}
			} finally {
				if (!cancelled) setIsTransfersLoading(pending)
			}
		}
		void loadTransfers()
		return () => {
			cancelled = true
			if (retryTimer !== undefined) window.clearTimeout(retryTimer)
		}
	}, [entryId, snapshotMeta?.revision, t, transferRetryNonce])

	// On-demand gameweek scoreboard + squad
	useEffect(() => {
		if (!loadGameweekData) {
			setIsLoading(false)
			setGameweekState(undefined)
			return
		}

		const requestId = gwRequestIdRef.current + 1
		gwRequestIdRef.current = requestId
		setGameweekError(null)

		const cachedEvent = peekEntryEventResult(entryId, selectedGameweek)
		const cachedState = peekEntryGameweekState(entryId, selectedGameweek)
		setGameweekState(cachedState)
		let cancelled = false
		let retryTimer: number | undefined
		const schedulePendingRetry = () => {
			if (retryTimer !== undefined || cachedState !== 'PENDING') return
			retryTimer = window.setTimeout(() => {
				if (!cancelled) {
					// The session cache deliberately keeps PENDING short-lived; a
					// retry must be able to replace the null projection after Data
					// finishes its rich sync.
					setGameweekRetryNonce(value => value + 1)
				}
			}, 10_000)
		}
		if (cachedEvent !== undefined && teamStats?.eventId === selectedGameweek) {
			setGameweekState(cachedState ?? 'READY')
			setEmptyStateMessage(null)
			setIsLoading(false)
			return
		}
		// Sync apply cache hit without network
		if (cachedEvent !== undefined && cachedEvent !== null) {
			setGameweekState(cachedState ?? 'READY')
			setEmptyStateMessage(null)
			applyGameweekResult(cachedEvent)
			setIsLoading(false)
			setEmptyStateMessage(null)
			return
		}
		const forceGameweekFetch =
			gameweekRetryNonce > 0 &&
			cachedEvent === null &&
			cachedState === 'PENDING'
		if (cachedEvent === null && !forceGameweekFetch) {
			setTeamStats(null)
			setGameweekState(cachedState)
			setEmptyStateMessage(formatEmptyStateMessage(cachedState))
			schedulePendingRetry()
			setIsLoading(false)
			return () => {
				cancelled = true
				if (retryTimer !== undefined) window.clearTimeout(retryTimer)
			}
		}

		const loadGw = async () => {
			setIsLoading(true)
			setTeamStats(null)
			setGameweekState(undefined)
			setEmptyStateMessage(null)
			try {
				const entryEventResult = await getEntryEventResultCached(
					entryId,
					selectedGameweek,
					{
						isCurrentGameweek: selectedGameweek === currentGameweek,
						force: forceGameweekFetch,
						snapshotRevision: reviewRevisionForGameweek(
							snapshotMeta,
							selectedGameweek
						)
					}
				)
				if (requestId !== gwRequestIdRef.current) return
				const resolvedState =
					peekEntryGameweekState(entryId, selectedGameweek) ??
					(entryEventResult ? 'READY' : undefined)
				setGameweekState(resolvedState)
				if (!entryEventResult) {
					setTeamStats(null)
					if (resolvedState === 'PENDING') {
						retryTimer = window.setTimeout(() => {
							if (!cancelled) {
								setGameweekRetryNonce(value => value + 1)
							}
						}, 10_000)
					}
					setEmptyStateMessage(
						formatEmptyStateMessage(
							peekEntryGameweekState(entryId, selectedGameweek)
						)
					)
					return
				}
				applyGameweekResult(entryEventResult)
			} catch (loadError) {
				if (isSnapshotRequestSuperseded(loadError)) return
				if (requestId !== gwRequestIdRef.current) return
				console.error('[team stats] gameweek load failed:', loadError)
				setGameweekError(t('loadFailed'))
				setTeamStats(null)
			} finally {
				if (requestId === gwRequestIdRef.current) setIsLoading(false)
			}
		}

		void loadGw()
		return () => {
			cancelled = true
			gwRequestIdRef.current += 1
			if (retryTimer !== undefined) window.clearTimeout(retryTimer)
		}

		function applyGameweekResult(entryEventResult: EntryEventResult) {
			setGameweekState('READY')
			const identity = identityFromEventResult(entryEventResult)
			identityRef.current = identity
			const history = peekEntryHistory(entryId)
			const historyResults = history?.results ?? []
			const seasonHistory = history?.history ?? []
			const transfers = peekTransferHistory(entryId) ?? []

			setSeasonOverall(
				buildSeasonOverallSnapshot(identity, historyResults, { preseason })
			)
			const mapped = mapApiDataToTeamStats(
				entryEventResult,
				historyResults,
				seasonHistory,
				transfers
			)
			setTeamStats(mapped)
			if (historyResults.length > 0 || transfers.length > 0) {
				setSeasonLogs({
					historyRows: mapped.historyRows,
					seasonHistoryRows: mapped.seasonHistoryRows,
					chipUsageRows: mapped.chipUsageRows,
					chipCounts: mapped.chipCounts,
					transferRows: mapped.transferRows
				})
			}
		}

		function formatEmptyStateMessage(state: MyFplReviewState | undefined) {
			if (state === 'PENDING') {
				return null
			}
			if (state === 'UNAVAILABLE') {
				return t('gameweekReviewUnavailable', { gameweek: selectedGameweek })
			}
			return t('noStatsForGameweek', { gameweek: selectedGameweek })
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- intentional GW gate
	}, [
		entryId,
		selectedGameweek,
		loadGameweekData,
		currentGameweek,
		gameweekRetryNonce,
		preseason,
		snapshotMeta?.revision,
		t
	])

	return {
		currentGameweek,
		reviewState,
		managerReview,
		emptyStateMessage,
		error: gameweekError ?? baseError,
		gameweekState,
		isLoading,
		isTransfersLoading,
		transferState,
		seasonLogs,
		seasonOverall,
		selectedGameweek,
		setSelectedGameweek,
		teamStats,
		pastSeasonsState,
		snapshotMeta
	}
}

export { identityFromEntrySummary } from '../_lib/team-stats-model'
