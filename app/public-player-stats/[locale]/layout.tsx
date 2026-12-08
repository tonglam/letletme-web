import LocaleDocument, {
	localeDocumentMetadata,
	type LocaleLayoutProps
} from '@/components/layout/LocaleDocument'

export const generateMetadata = localeDocumentMetadata

export default function PublicPlayerStatsDocument(props: LocaleLayoutProps) {
	return <LocaleDocument {...props} publicPath="/explore/player-stats" />
}
