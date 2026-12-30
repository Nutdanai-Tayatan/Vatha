import SiteHeader from "../site-header";

export const metadata = { title: "Research", robots: { index: false, follow: false } };

const windows = "http://127.0.0.1:38825";
const collections = [
  {
    id: "references", title: "References",
    entries: [
      ["AI Model Research", "/research/model", "Compare voice models and transcription approaches."],
      ["SaaS Ref", "/research/saas-ref", "Browse product benchmarks and the AI landing-page shortlist."],
      ["Mobile UX Research", "/research/mobile-ux", "Explore mobile capture, review and role-play workflows."],
    ],
  },
  {
    id: "windows", title: "Windows demos",
    note: "These demos open in the local Vatha service. Start it on your Windows computer before opening them.",
    entries: [
      ["AI Voice Role Play", `${windows}/role-play`, "Practice a customer conversation with a voice agent."],
      ["Two-track transcription · Soniox", `${windows}/conversation?engine=soniox`, "Transcribe the microphone and Windows audio separately."],
      ["Two-track transcription · Web Speech", `${windows}/conversation`, "Compare the browser transcription workflow."],
      ["Google Meet transcript", `${windows}/meet-transcript`, "Retrieve a transcript from a meeting with transcription enabled."],
      ["Windows setup", "/research/windows-tests", "Open the Windows test guide and local links."],
    ],
  },
  {
    id: "web-demos", title: "Web and mobile demos",
    entries: [
      ["Call history", "/research/history", "Sign in to review archived recordings and transcripts."],
      ["Mobile audio", "/research/mobile-audio", "Compare microphone input and an audio sample on separate tracks."],
      ["Browser-to-browser call", "/research/mobile-call", "Test a two-sided voice call from a shared link."],
      ["Mobile dialer", "/research/mobile-dial", "Open the restricted outbound-calling pilot."],
      ["Meeting bot", "/research/meeting-bot", "Open the restricted online meeting-bot pilot."],
      ["Android recorder", "/downloads/vatha-android-recorder.apk", "Download the Android dual-track recorder APK."],
    ],
  },
];

export default function ResearchPage() {
  return (
    <>
      <SiteHeader research />
      <main className="site-width research-home">
        <h1>Research</h1>
        <p className="research-intro">Vatha prototypes, technical experiments, and product references.</p>
        {collections.map(({ id, title, note, entries }) => (
          <section className="research-collection" key={id} id={id} aria-labelledby={`${id}-title`}>
            <h2 id={`${id}-title`}>{title}</h2>
            {note && <p className="research-note">{note}</p>}
            <ul className="research-grid">
              {entries.map(([label, href, description]) => (
                <li key={href}><a href={href} className="research-entry">
                  <strong>{label}</strong><span>{description}</span>
                </a></li>
              ))}
            </ul>
          </section>
        ))}
      </main>
    </>
  );
}
