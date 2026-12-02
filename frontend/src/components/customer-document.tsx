import type { ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";

export function CustomerDocument({ children }: { children: ReactNode }) {
  return <main className="min-h-screen bg-muted/70 px-3 py-4 text-foreground sm:px-6 sm:py-9 print:min-h-0 print:bg-white print:p-0">
    <div className="mx-auto max-w-2xl print:max-w-none">
      <Link href="/" aria-label="BillKu" className="bx-enter mb-3 inline-flex min-h-11 items-center gap-2 rounded-md px-1 font-semibold tracking-tight text-primary focus-visible:outline-2 focus-visible:outline-primary sm:mb-5 print:hidden">
        <Image src="/icons/icon-192x192.png" alt="" width={30} height={30} />
        BillKu
      </Link>
      <article className="space-y-6 rounded-xl border border-t-2 border-t-primary bg-card p-5 text-card-foreground shadow-sm sm:space-y-7 sm:p-9 print:rounded-none print:border-0 print:bg-white print:p-0 print:text-black print:shadow-none">
        {children}
      </article>
    </div>
  </main>;
}
