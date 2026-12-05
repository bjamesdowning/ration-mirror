const SUPADATA_BADGE_HREF = "https://supadata.ai/r/CV6VH62R";
const SUPADATA_BADGE_LIGHT_SRC =
	"https://supadata.ai/badge/powered-by-supadata-light.svg";
const SUPADATA_BADGE_DARK_SRC =
	"https://supadata.ai/badge/powered-by-supadata-dark.svg";

/** Server-rendered homepage badge. Both theme assets stay in the HTML. */
export function PoweredBySupadata() {
	return (
		<a
			href={SUPADATA_BADGE_HREF}
			rel="sponsored noopener"
			target="_blank"
			className="splash-supadata-badge"
		>
			<img
				src={SUPADATA_BADGE_LIGHT_SRC}
				alt="Powered by Supadata"
				width={232}
				height={54}
				className="dark:hidden"
			/>
			<img
				src={SUPADATA_BADGE_DARK_SRC}
				alt="Powered by Supadata"
				width={232}
				height={54}
				className="hidden dark:inline"
			/>
		</a>
	);
}
