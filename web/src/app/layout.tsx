import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import type { ReactNode } from "react";

import "../styles.css";

import { InlineScript } from "../components/InlineScript";
import en from "../i18n/locales/en/public.json";
import { SITE_DESCRIPTION, SITE_NAME, SITE_SHARE_IMAGE, jsonLdScript, siteUrl, softwareJsonLd } from "../lib/site";
import { deviceLanguage, SIGNED_IN_HINT_KEY } from "../lib/appStorage";
import { apiOrigin, relayApiEndpoint } from "../lib/apiOrigin";
import { earlyAuthProbeScript } from "../lib/earlyAuthProbe";
import { OVERLAY_TAKEOVER_QUERY } from "../lib/breakpoints";
import { LANDING_SHOWCASE_SHOT, LANDING_SHOWCASE_SIZES } from "../lib/landing";
import { Providers } from "./providers";

// Relay's own faces, vendored and subset to Latin: Han and every other script
// falls through the stacks in styles/tokens/type-motion.css and palette.css to
// the platform's locale-matched CJK faces (chosen by <html lang>). Bricolage
// Grotesque (variable wght 400-700) carries every interface and display role —
// titles, navigation, buttons, conversation text; IBM Plex Mono Regular (400)
// carries code, terminal output, commands and logs. next/font sizes a local
// fallback to each face's metrics, so the swap after first paint does not shift layout.
const appSans = localFont({
  src: "./fonts/BricolageGrotesque-Variable-Latin.woff2",
  variable: "--font-app-sans",
  display: "swap",
  weight: "400 700",
  style: "normal",
});

const appMono = localFont({
  src: "./fonts/IBMPlexMono-Regular-Latin.woff2",
  variable: "--font-app-mono",
  display: "swap",
  weight: "400",
  style: "normal",
});

// Search and link previews describe the signed-out landing page, in English:
// the export is one HTML file, so it carries one language. Only a build that
// declares its public address (NEXT_PUBLIC_RELAY_SITE_URL) is indexable; see
// lib/site.ts.
const site = siteUrl();
const pageTitle = en.landing.page_title;
const pageDescription = SITE_DESCRIPTION;
const shareTitle = `${SITE_NAME} — ${en.landing.headline}`;
// The card states the landing headline, so its alt text is that headline.
const shareImage = { ...SITE_SHARE_IMAGE, alt: `${SITE_NAME}: ${en.landing.headline}` };

export const metadata: Metadata = {
  ...(site ? { metadataBase: site } : {}),
  title: pageTitle,
  description: pageDescription,
  applicationName: SITE_NAME,
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: SITE_NAME, statusBarStyle: "default" },
  other: { "apple-mobile-web-app-capable": "yes" },
  icons: {
    icon: [{ url: "/favicon.svg", type: "image/svg+xml", sizes: "any" }],
    shortcut: "/favicon.svg",
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  robots: site ? { index: true, follow: true, "max-image-preview": "large" } : { index: false, follow: false },
  ...(site
    ? {
        alternates: { canonical: "/" },
        openGraph: {
          type: "website",
          url: "/",
          siteName: SITE_NAME,
          title: shareTitle,
          description: pageDescription,
          locale: "en_US",
          images: [shareImage],
        },
        twitter: {
          card: "summary_large_image",
          title: shareTitle,
          description: pageDescription,
          images: [shareImage],
        },
      }
    : {}),
};

const jsonLd = site ? jsonLdScript(softwareJsonLd(site, pageDescription)) : null;

export const viewport: Viewport = {
  viewportFit: "cover",
  /* The shell is 100dvh with the composer docked at its foot; letting the
     on-screen keyboard resize the layout keeps the composer above it
     (Chrome on Android; iOS Safari ignores the key). */
  interactiveWidget: "resizes-content",
};

// Start fetching the public hero while the JavaScript downloads. Share its
// responsive cuts (and theme/language cut) with the img that renders after hydration.
const heroBase = `/landing/${LANDING_SHOWCASE_SHOT}`;
const heroSizes = LANDING_SHOWCASE_SIZES;

const themeScript = `(function(){try{
  var root=document.documentElement;
  var l=null,t=null,hint=null;
  try{
    l=localStorage.getItem("relay-web.language");
    t=localStorage.getItem("relay-web.theme");
    hint=localStorage.getItem(${JSON.stringify(SIGNED_IN_HINT_KEY)});
  }catch(e){}
  if(l!=="en"&&l!=="zh-CN"&&l!=="zh-TW")l=(${deviceLanguage.toString()})(navigator.languages&&navigator.languages.length?navigator.languages:[navigator.language||""]);
  root.setAttribute("lang",l);
  t=t||"system";
  if(t==="contrast"||t==="contrast-dark"){t="system";localStorage.setItem("relay-web.theme","system");}
  var d=matchMedia("(prefers-color-scheme: dark)").matches;
  var r=(t==="dark"||(t!=="light"&&d))?"dark":"light";
  root.setAttribute("data-theme",r);
  var p=location.pathname;
  if((p==="/"||p==="")&&hint!=="1"){
    root.setAttribute("data-relay-public-landing","");
    var ts=r==="light"?"-light":"";
    var ls=(l==="zh-CN"||l==="zh-TW")?"-"+l:"";
    var phone=matchMedia(${JSON.stringify(OVERLAY_TAKEOVER_QUERY)}).matches;
    var hb=phone?"/landing/home-mobile"+ts+(l==="en"?"":"-zh-CN"):${JSON.stringify(heroBase)}+ts+ls;
    var k=document.createElement("link");
    k.rel="preload";k.as="image";k.href=hb+".webp";
    k.setAttribute("data-relay-hero","");
    if(!phone){
      k.setAttribute("imagesrcset",hb+"-800w.webp 800w, "+hb+".webp 1600w");
      k.setAttribute("imagesizes",${JSON.stringify(heroSizes)});
    }
    k.setAttribute("fetchpriority","high");
    document.head.appendChild(k);
  }
  var sync=function(){
    var color=getComputedStyle(root).getPropertyValue("--surface-0").trim();
    if(!color)return false;
    var meta=document.querySelector('meta[name="theme-color"][data-relay-theme-color]');
    if(!meta){
      meta=document.createElement("meta");
      meta.setAttribute("name","theme-color");
      meta.setAttribute("data-relay-theme-color","");
      document.head.appendChild(meta);
    }
    meta.removeAttribute("media");
    meta.setAttribute("content",color);
    return true;
  };
  if(!sync())document.addEventListener("DOMContentLoaded",sync,{once:true});
  ${earlyAuthProbeScript(relayApiEndpoint("/auth/me"), SIGNED_IN_HINT_KEY)}
}catch(e){}})();`;

// A UI hosted apart from its API (NEXT_PUBLIC_RELAY_API_ORIGIN) reaches a
// second host: open that connection while the page's own code downloads. The
// requests are credentialed, which is the pool a plain preconnect warms.
const apiPreconnect = apiOrigin();

export default function RootLayout({ children }: { children: ReactNode }) {
  // The default language is English; the client App updates both
  // document.documentElement.lang and document.title from the user's
  // saved preference once it hydrates.
  return (
    <html
      lang="en"
      className={`${appSans.variable} ${appMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        {/* Resolve the saved language and theme before first paint, then derive
            browser chrome from the same canvas token as the rendered page. */}
        {apiPreconnect ? <link rel="preconnect" href={apiPreconnect} /> : null}
        <InlineScript html={themeScript} />
        {jsonLd ? <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} /> : null}
      </head>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
