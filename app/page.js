import Image from "next/image";
import SiteHeader from "./site-header";

const download = "https://github.com/Nutdanai-Tayatan/Vatha/archive/refs/heads/main.zip";

export default function HomePage() {
  return (
    <>
      <SiteHeader />
      <main>
        <section className="landing-hero" aria-labelledby="landing-title">
          <div className="site-width hero-inner">
            <div className="hero-copy">
              <div className="hero-symbol">
                <Image src="/brand/vatha-icon.png" alt="" width={80} height={80} unoptimized />
              </div>
              <h1 id="landing-title">Know what to do after every call.</h1>
              <p>Capture the conversation, see what was agreed, and follow up with confidence.</p>
              <div className="download-group">
                <a className="download-link" href={download}>Download for Windows <span aria-hidden="true">↓</span></a>
                <p className="download-note">Pilot source ZIP. Setup required.</p>
              </div>
            </div>
          </div>
        </section>
      </main>
    </>
  );
}
