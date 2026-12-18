import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { ThemeToggle } from "@/components/shell/theme-toggle";
import { Brand } from "@/components/shell/topbar";
import s from "./article-page.module.css";

export function GuideNav({ index = false, showStart = true }: { index?: boolean; showStart?: boolean }) {
  return <nav className={s.nav} aria-label="Main">
    <Brand />
    <div>
      {!index && <Link href="/faq">FAQ</Link>}
      <ThemeToggle />
      {showStart && <Link className={s.start} href="/">Start a free phone <ArrowUpRight size={16} /></Link>}
    </div>
  </nav>;
}
