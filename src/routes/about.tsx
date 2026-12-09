import { createFileRoute, Link } from "@tanstack/react-router";
import stillFilm from "@/assets/still-film.jpg";
import { BrandMark } from "@/components/BrandMark";

export const Route = createFileRoute("/about")({
  head: () => ({
    meta: [
      { title: "About Eva Download — powered by Maglev engines" },
      {
        name: "description",
        content:
          "Eva turns your share sheet into a universal save button for videos, photo posts, playlists, HLS/DASH streams, and subtitles.",
      },
      { property: "og:title", content: "About Eva Download" },
      {
        property: "og:description",
        content: "Share a link, pick a format, save the file. No context-switching.",
      },
    ],
  }),
  component: About,
});

const steps = [
  {
    n: "01",
    title: "Install Eva",
    body: "Open Eva in Chrome on Android and choose “Add to Home Screen”. Eva joins your native share sheet.",
  },
  {
    n: "02",
    title: "Share any link",
    body: "Videos, photo carousels, YouTube playlists, HLS/DASH streams, or batch-paste multiple URLs at once.",
  },
  {
    n: "03",
    title: "Pick format & subtitles",
    body: "Choose resolution (including HDR), audio-only bitrate, full-size photos, or search 21 free subtitle providers.",
  },
  {
    n: "04",
    title: "It's yours",
    body: "Files land in your device Downloads and local library with JSON backup/restore. Zero ads, zero tracking.",
  },
];

const PLATFORMS = [
  "YouTube",
  "Instagram",
  "TikTok",
  "X",
  "Bluesky",
  "Reddit",
  "Tumblr",
  "Flickr",
  "Pinterest",
  "Streamable",
  "Vimeo",
  "Twitch",
  "Facebook",
  "Bilibili",
  "Rumble",
  "JioSaavn",
  "HLS (.m3u8)",
  "DASH (.mpd)",
];

function About() {
  return (
    <main className="mx-auto min-h-dvh max-w-[430px] px-5 pb-16 pt-[max(1.25rem,env(safe-area-inset-top))]">
      <header className="flex items-center justify-between">
        <Link to="/" aria-label="Eva Download home">
          <BrandMark compact />
        </Link>
        <Link to="/" className="eyebrow hover:text-ink">
          Home
        </Link>
      </header>

      <section className="mt-10">
        <span className="eyebrow">Share-to-save · Maglev Engine</span>
        <h1 className="mt-3 font-display text-[40px] leading-[0.98] tracking-tight text-ink text-balance">
          Tap share.
          <br />
          Keep the file.
        </h1>
        <p className="mt-4 text-[15px] leading-relaxed text-ink/65">
          Eva combines an editorial bottom-sheet UX with Maglev's multi-engine extraction, photo
          readers, HLS/DASH stream stitching, playlist queueing, and 21-source subtitle finder.
        </p>
      </section>

      <figure className="mt-8 overflow-hidden rounded-2xl outline-1 -outline-offset-1 outline-ink/10">
        <img
          src={stillFilm}
          alt="A film still shown as a cover image"
          width={1088}
          height={608}
          className="aspect-video w-full object-cover"
        />
      </figure>

      <section className="mt-10">
        <span className="eyebrow">How it works</span>
        <ol className="mt-4 divide-y divide-line/10 border-y border-line/10">
          {steps.map((s) => (
            <li key={s.n} className="grid grid-cols-[3rem_1fr] gap-3 py-5">
              <span className="font-mono text-[11px] text-accent">{s.n}</span>
              <div>
                <h2 className="font-display text-[17px] leading-tight text-ink">{s.title}</h2>
                <p className="mt-1.5 text-[13px] leading-relaxed text-ink/60">{s.body}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section className="mt-10">
        <span className="eyebrow">Supported sources</span>
        <div className="mt-3 flex flex-wrap gap-2">
          {PLATFORMS.map((p) => (
            <span
              key={p}
              className="rounded-full border border-line/20 px-3 py-1.5 text-[12px] font-medium text-ink/80"
            >
              {p}
            </span>
          ))}
        </div>
        <p className="mt-3 font-mono text-[10px] leading-relaxed text-ink/45">
          On iPhone, web apps can't join the share sheet yet — copy the link and paste it into Eva
          instead.
        </p>
      </section>

      <section className="mt-10 rounded-2xl bg-ink p-5 text-paper">
        <span className="eyebrow text-paper/50">Optional yt-dlp microservice</span>
        <p className="mt-2 text-[13px] leading-relaxed text-paper/80">
          Eva extracts YouTube, Instagram, TikTok, X, Bluesky, Tumblr, Flickr, Reddit, Streamable,
          and HLS/DASH streams directly. Set <span className="font-mono">EVA_EXTRACTOR_URL</span> to
          also route any site through your self-hosted <span className="font-mono">yt-dlp</span>{" "}
          server.
        </p>
        <pre className="mt-4 overflow-x-auto rounded-lg bg-paper/5 p-3 font-mono text-[10px] leading-relaxed text-paper/70">{`GET {base}/info?url=…
GET {base}/playlist?url=…
GET {base}/download?url=…&format={id}`}</pre>
      </section>

      <section className="mt-10 border-t border-line/10 pt-5">
        <span className="eyebrow">Personal use</span>
        <p className="mt-2 text-[13px] leading-relaxed text-ink/60">
          Eva is a personal tool. Only save media you have the right to keep. Subtitle and
          extraction engines adapted from open-source Kaos599/Maglev (GPL-3.0).
        </p>
      </section>

      <Link
        to="/"
        className="mt-10 block w-full rounded-full bg-accent px-4 py-3.5 text-center font-display text-[15px] tracking-tight text-on-accent active:scale-[0.99]"
      >
        Open Eva
      </Link>
    </main>
  );
}
