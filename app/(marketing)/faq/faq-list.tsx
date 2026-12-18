"use client";

import { ArrowRight, ChevronDown } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { Faq } from "../../../lib/site-content";
import s from "./faq.module.css";

type Item = Faq & { id: string };

const when = (d: string) => <time className={s.date} dateTime={d}>{formatDate(d)}</time>;
const formatDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "2-digit", year: "numeric", timeZone: "UTC" });

/** Search box and one-line questions. Every answer stays in the HTML, so search engines read it. */
export function FaqList({ items }: { items: Item[] }) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = q ? items.filter(f => `${f.q} ${f.a}`.toLowerCase().includes(q)) : items;
  return <>
    <header className={s.hero}>
      <h1>Questions &amp; guides</h1>
      <label className={s.search}>
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="7" cy="7" r="4.8" /><path d="m10.6 10.6 3.4 3.4" strokeLinecap="round" /></svg>
        <input type="search" placeholder="Search questions..." aria-label="Search questions" value={query} onChange={e => setQuery(e.target.value)} />
      </label>
    </header>
    <div className={s.count} role="status">{shown.length} {shown.length === 1 ? "question" : "questions"}</div>
    <ol className={s.list}>
      {items.map(f => <li key={f.id} id={f.id} hidden={!shown.includes(f)}>
        {f.article
          ? <Link href={f.article} className={s.row}><span className={s.q}>{f.q}</span>{when(f.date)}<ArrowRight size={18} /></Link>
          : <details>
            <summary className={s.row}><span className={s.q}>{f.q}</span>{when(f.date)}<ChevronDown size={18} /></summary>
            <p>{f.a.split(/`([^`]+)`/).map((part, i) => i % 2 ? <code key={i}>{part}</code> : part)}{f.link && <> <Link href={f.link.href}>{f.link.text}</Link>.</>}</p>
          </details>}
      </li>)}
    </ol>
    {shown.length === 0 && <p className={s.empty}>No question matches “{query}”.</p>}
  </>;
}
