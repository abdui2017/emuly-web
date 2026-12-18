import type { Metadata } from "next";
import Link from "next/link";
import { GuideNav } from "@/components/marketing/guide-nav";
import { FAQS, FAQ_DESCRIPTION, FAQ_TITLE, faqId, faqJsonLd } from "../../../lib/site-content";
import { FaqList } from "./faq-list";
import s from "./faq.module.css";

export const metadata: Metadata = {
  title: FAQ_TITLE,
  description: FAQ_DESCRIPTION,
  alternates: { canonical: "/faq", types: { "text/markdown": "/faq.md" } },
  openGraph: { type: "article", url: "/faq", title: FAQ_TITLE, description: FAQ_DESCRIPTION, siteName: "Emuly" },
};

export default function FaqPage() {
  return <div className={s.root}>
    <GuideNav index />
    <main id="main-content" tabIndex={-1} className={s.main}>
      {/* Newest first. The landing page keeps the FAQS order. */}
      <FaqList items={[...FAQS].sort((a, b) => b.date.localeCompare(a.date)).map(f => ({ ...f, id: faqId(f.q) }))} />
      <p className={s.cta}>Still unsure? <Link href="/">Start a free phone</Link> and see for yourself.</p>
    </main>
    <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd()).replace(/</g, "\\u003c") }} />
  </div>;
}
