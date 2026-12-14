import Image from "next/image";
import { cn } from "@/lib/utils";

// where an order goes and what holds it to its terms
const PARTS: { name: string; does?: string; logo?: string; tone: string }[] = [
  { name: "CoinGecko", does: "prices", tone: "hover:text-[#4bcc00]" },
  { name: "pump.fun", does: "coins", tone: "hover:text-[#e8761a]" },
  { name: "PumpSwap", does: "pools", tone: "hover:text-[#2f7fe0]" },
  { name: "Solana", logo: "solana.svg", tone: "hover:text-[#8a35f0]" },
  { name: "Solana Pay", tone: "hover:text-[#12945a]" },
  { name: "Lighthouse", does: "time guard", tone: "hover:text-[#d9455f]" },
  { name: "Memo", does: "receipts", tone: "hover:text-[#0e8f9e]" },
  { name: "Helius", does: "RPC", tone: "hover:text-[#7a4fe0]" },
];

/** The on-chain parts rolling past in grey; one takes its colour under the pointer, and the row waits. */
export function Chain() {
  return (
    <div className="group overflow-hidden [mask-image:linear-gradient(90deg,transparent,#000_8%,#000_92%,transparent)]">
      <div className="flex w-max group-hover:[animation-play-state:paused] motion-safe:animate-roll motion-reduce:w-full">
        {/* the second copy follows the first, so the roll has no seam */}
        {[0, 1].map((copy) => (
          <ul key={copy} aria-label={copy ? undefined : "Where orders go"} aria-hidden={copy === 1} className={cn("flex shrink-0 gap-12 pr-12 text-base font-medium whitespace-nowrap", copy ? "motion-reduce:hidden" : "motion-reduce:w-full motion-reduce:flex-wrap motion-reduce:justify-center motion-reduce:gap-x-6 motion-reduce:pr-0")}>
            {PARTS.map(({ name, does, logo, tone }) => (
              <li key={name} className={cn("group/part flex items-center gap-2 text-neutral-500 transition-colors", tone)}>
                {logo && <Image src={`/logos/${logo}`} width={18} height={18} alt="" unoptimized className="size-[18px] object-contain opacity-60 grayscale transition group-hover/part:opacity-100 group-hover/part:grayscale-0" />}
                {name}
                {does && <span className="font-normal text-neutral-500">{does}</span>}
              </li>
            ))}
          </ul>
        ))}
      </div>
    </div>
  );
}
