import PlayerStatsLayout from '@/app/[locale]/explore/player-stats/layout'
import {
	playerStatsMetadata,
	renderPlayerStatsPage,
	type PlayerStatsPageProps
} from '@/app/data/player-stats/PlayerStatsPageContent'

// Fail if the public renderer gains an implicit dependency on request identity.
export const dynamic = 'error'
export const dynamicParams = true
// Match the public bootstrap's event revalidation cadence.
export const revalidate = 5

// Render on first request. Production builds need no live GraphQL connection.
export function generateStaticParams() {
	return []
}

export const generateMetadata = playerStatsMetadata

export default async function PublicPlayerStatsPage({ params }: Pick<PlayerStatsPageProps, 'params'>) {
	return (
		<PlayerStatsLayout>
			{await renderPlayerStatsPage({ params, searchParams: Promise.resolve({}) }, true)}
		</PlayerStatsLayout>
	)
}
