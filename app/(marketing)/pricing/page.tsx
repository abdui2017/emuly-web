import { ArticlePage, articleMetadata } from "@/components/marketing/article-page";
import { PRICING } from "../../../lib/articles/pricing";

export const metadata = articleMetadata(PRICING);

export default function Page() {
  return <ArticlePage article={PRICING} cover="/pricing-phone.svg" />;
}
