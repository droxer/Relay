import en from "../../i18n/locales/en/public.json";
import zhCN from "../../i18n/locales/zh-CN/translation.json";
import zhTW from "../../i18n/locales/zh-TW/translation.json";
import { LANDING_INSTALL_COMMANDS, LANDING_SHOT_SIZE } from "../../lib/landing";
import { InlineScript } from "../InlineScript";
import { RelayMark } from "../RelayMark";
import { ICON } from "../icons";
import { LandingHero, PolicyLinks } from "./LandingHero";

function localized(key: "headline" | "lede" | "quickstart_title" | "quickstart_body" | "install_label" | "runtimes_label" | "runtimes_note" | "sign_in") {
  return <>
    <span data-preview-language="en">{en.landing[key]}</span>
    <span data-preview-language="zh-CN">{zhCN.landing[key]}</span>
    <span data-preview-language="zh-TW">{zhTW.landing[key]}</span>
  </>;
}

// The layout has already selected and started this exact responsive image.
const showPreviewImage = `(function(){
  var link=document.querySelector("link[data-relay-hero]");
  var image=document.getElementById("landing-preview-shot");
  if(!link||!image)return;
  image.sizes=link.imageSizes;
  image.srcset=link.imageSrcset;
  image.src=link.href;
})();`;

/** The export also serves private paths. Its head script reveals this markup only on the public root. */
export function LandingPreview() {
  return (
    <div className="landing landing-preview">
      <header className="landing-nav">
        <div className="landing-nav-inner">
          <span className="landing-brand">
            <RelayMark size={ICON.xl} tone="brand" />
            <span className="landing-wordmark">Relay</span>
          </span>
        </div>
      </header>
      <main className="landing-main">
        <LandingHero
          headline={localized("headline")}
          lede={localized("lede")}
          runtimesLabel={localized("runtimes_label")}
          runtimesNote={localized("runtimes_note")}
          policies={<>
            <PolicyLinks preview language="en" labels={en.landing} />
            <PolicyLinks preview language="zh-CN" labels={zhCN.landing} />
            <PolicyLinks preview language="zh-TW" labels={zhTW.landing} />
          </>}
          actions={<a className="landing-button landing-button-primary" href="/login">{localized("sign_in")}</a>}
          install={
            <div className="landing-quickstart">
              <div className="landing-quickstart-copy flex flex-col gap-(--sp-1-5) min-w-0">
                <h2 className="landing-quickstart-title">{localized("quickstart_title")}</h2>
                <p className="landing-quickstart-body">{localized("quickstart_body")}</p>
              </div>
              <div className="landing-install">
                <div className="landing-install-bar">
                  <span className="landing-install-label">{localized("install_label")}</span>
                </div>
                <div className="landing-install-row">
                  <span className="landing-install-prompt" aria-hidden="true">{LANDING_INSTALL_COMMANDS.unix.prompt}</span>
                  <code className="landing-install-code">{LANDING_INSTALL_COMMANDS.unix.command}</code>
                </div>
              </div>
            </div>
          }
          media={
            <figure className="landing-shot">
              {/* The theme-aware bootstrap supplies the already preloaded source. */}
              {/* eslint-disable-next-line @next/next/no-img-element -- static export */}
              <img id="landing-preview-shot" alt="" width={LANDING_SHOT_SIZE.width} height={LANDING_SHOT_SIZE.height}
                decoding="async" suppressHydrationWarning />
              <InlineScript html={showPreviewImage} />
            </figure>
          }
        />
      </main>
    </div>
  );
}
