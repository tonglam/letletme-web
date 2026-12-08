import {
	playerStatsMetadata,
	renderPlayerStatsPage,
	type PlayerStatsPageProps
} from '@/app/data/player-stats/PlayerStatsPageContent'
import { withCapacityRunForRequest } from '@/lib/capacity-run'

export const dynamic = 'force-dynamic'

export const generateMetadata = playerStatsMetadata

export default async function PlayerStatsPage(props: PlayerStatsPageProps) {
	return withCapacityRunForRequest(() => renderPlayerStatsPage(props))
}
