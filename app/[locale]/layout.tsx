import LocaleDocument, {
	localeDocumentMetadata,
	type LocaleLayoutProps
} from '@/components/layout/LocaleDocument'
import { routing } from '@/i18n/routing'

export function generateStaticParams() {
	return routing.locales.map(locale => ({ locale }))
}

export const generateMetadata = localeDocumentMetadata

export default function LocaleLayout(props: LocaleLayoutProps) {
	return <LocaleDocument {...props} />
}
