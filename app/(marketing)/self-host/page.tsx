import type { Metadata } from "next";
import { ArrowUpRight, Plus } from "lucide-react";
import { GuideNav } from "@/components/marketing/guide-nav";
import { CopyButton } from "@/components/ui/copy-button";
import { SELF_HOST_SETUP_PROMPT } from "../../../lib/selfhost-setup-prompt";
import { SELF_HOST_ANSWER, SELF_HOST_DESCRIPTION, SELF_HOST_FAQS, SELF_HOST_STEPS, SELF_HOST_TITLE } from "../../../lib/site-content";
import s from "./self-host.module.css";

export const metadata: Metadata = {
  title: SELF_HOST_TITLE,
  description: SELF_HOST_DESCRIPTION,
  alternates: { canonical: "/self-host", types: { "text/markdown": "/self-host.md" } },
  openGraph: { type: "article", url: "/self-host", title: SELF_HOST_TITLE, description: SELF_HOST_DESCRIPTION, siteName: "Emuly" },
  twitter: { card: "summary_large_image", title: SELF_HOST_TITLE, description: SELF_HOST_DESCRIPTION },
};

const GH = "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z";

const STEP_ICONS = [
  <svg key="prompt" viewBox="0 0 36 36" fill="none">
    <rect x="2" y="5" width="32" height="26" rx="6" fill="#253758" />
    <path d="M2 11a6 6 0 0 1 6-6h20a6 6 0 0 1 6 6v1H2Z" fill="#50678f" />
    <circle cx="7" cy="8.5" r="1.2" fill="#ff9489" />
    <circle cx="11" cy="8.5" r="1.2" fill="#ffcf75" />
    <circle cx="15" cy="8.5" r="1.2" fill="#70e3c4" />
    <path d="m9 17 4 4-4 4" stroke="#79e8ce" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M17 25h8" stroke="white" strokeWidth="2.2" strokeLinecap="round" />
  </svg>,
  <svg key="docker" viewBox="0 0 36 36" fill="#1679ed">
    <path d="M1 17.5h21c2.1 0 3.6-.3 5-1.2-1.6-2-1.5-4.7-.4-6.8 2.2 1 3.6 2.6 4 4.8 1.9-.5 3.7-.2 5.2.7-1 2.8-3.3 4.1-6.1 4.1C26.9 27.3 21 31 12.6 31 5.4 31 1 26.2 1 17.5Z" />
    <path d="M3 13h4v3.5H3zm5 0h4v3.5H8zm5 0h4v3.5h-4zm5 0h4v3.5h-4zM8 8.5h4V12H8zm5 0h4V12h-4zM13 4h4v3.5h-4z" />
  </svg>,
  <svg key="github" viewBox="-1 -1 18 18" fill="currentColor"><path d={GH} /></svg>,
  <svg key="phone" viewBox="0 0 36 36" fill="none">
    <rect x="6" y="1" width="21" height="34" rx="5" fill="#253758" />
    <rect x="8" y="3" width="17" height="30" rx="3.5" fill="#6296ff" />
    <path d="M8 23Q13 15 25 12v17a4 4 0 0 1-4 4h-9a4 4 0 0 1-4-4Z" fill="#3567d9" />
    <path d="M14 4.5h5" stroke="#253758" strokeWidth="2" strokeLinecap="round" />
    <circle cx="26" cy="25" r="9" fill="#108567" stroke="var(--panel)" strokeWidth="2" />
    <path d="m22 25 2.7 2.7 5.2-5.5" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>,
];
const STEPS = SELF_HOST_STEPS.map(([who, title], i) => ({ who, title, icon: STEP_ICONS[i] }));

const BASE = "https://emuly.xyz";
const plain = (t: string) => t.replace(/`/g, "");
const JSON_LD = [
  { "@context": "https://schema.org", "@type": "HowTo", name: "Self-host Emuly", description: SELF_HOST_DESCRIPTION, url: `${BASE}/self-host`,
    step: SELF_HOST_STEPS.map(([who, what], i) => ({ "@type": "HowToStep", position: i + 1, name: `${who}: ${what}` })) },
  { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: SELF_HOST_FAQS.map(([q, a]) => ({
    "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: plain(a) } })) },
  { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [
    { "@type": "ListItem", position: 1, name: "Emuly", item: BASE },
    { "@type": "ListItem", position: 2, name: "Self-host", item: `${BASE}/self-host` } ] },
];
/** Inline `code` in an answer. */
const withCode = (t: string) => t.split(/`([^`]+)`/).map((part, i) => i % 2 ? <code key={i}>{part}</code> : part);

export default function SelfHostPage() {
  return <div className={s.root}>
    <GuideNav showStart={false} />
    <main id="main-content" tabIndex={-1} className={s.wrap}>
      <header>
        <h1>Self-host Emuly</h1>
        <p className={s.answer}>{SELF_HOST_ANSWER}</p>
        <div className={s.actions}>
          <CopyButton text={SELF_HOST_SETUP_PROMPT} label="Copy setup prompt" toast="Setup prompt copied. Paste it into your coding agent" />
          <a href="https://github.com/codewarnab/emuly/blob/main/docs/SELF-HOST.md" target="_blank" rel="noopener noreferrer">Manual guide <ArrowUpRight size={16} /></a>
        </div>
      </header>

      <ol className={s.steps} aria-label="Setup steps">
        {STEPS.map(step => <li key={step.title}>
          <span className={s.icon} aria-hidden="true">{step.icon}</span>
          <span className={s.who}>{step.who}</span>
          <strong>{step.title}</strong>
        </li>)}
      </ol>

      <section className={s.faq} aria-labelledby="self-host-faq">
        <h2 id="self-host-faq">Questions</h2>
        {SELF_HOST_FAQS.map(([q, a]) => <details key={q}><summary>{q}<Plus size={18} aria-hidden="true" /></summary><p>{withCode(a)}</p></details>)}
      </section>
    </main>
    <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(JSON_LD).replace(/</g, "\\u003c") }} />
  </div>;
}
