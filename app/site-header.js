import Image from "next/image";
import Link from "next/link";

export default function SiteHeader({ research = false }) {
  return (
    <header className="site-header">
      <div className="site-width header-inner">
        <Link className="wordmark" href="/" aria-label="Vatha home">
          <Image src="/brand/vatha-wordmark.png" alt="Vatha" width={114} height={41} unoptimized />
        </Link>
        <nav className="header-actions" aria-label="Main navigation">
          <Link href="/research" aria-current={research ? "page" : undefined}>Research</Link>
          <a className="login-link" href="/history">Login</a>
        </nav>
      </div>
    </header>
  );
}
