import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useResolvedTheme } from "../../hooks/useResolvedTheme";
import {
  LANDING_PHONE_SHOT_SIZE,
  LANDING_SHOT_SIZE,
  LANDING_SHOWCASE_SHOT,
  LANDING_SHOWCASE_SIZES,
  LANDING_TOUR_SIZES,
  landingShotSrc,
  landingShotSrcSet,
  type LandingShot as Shot,
} from "../../lib/landing";
import { Dialog, DialogPortal, DialogBackdrop, DialogContent, DialogTitle, DialogTrigger, DialogClose } from "../ui/dialog";

/** Keep the responsive thumbnail small; load the full cut when it is opened. */
export function LandingShot({ shot, alt, eager = false }: { shot: Shot; alt: string; eager?: boolean }) {
  const { t, i18n } = useTranslation();
  const theme = useResolvedTheme();
  const [zoomed, setZoomed] = useState(true);
  const phone = shot === "home-mobile";
  const showcase = phone || shot === LANDING_SHOWCASE_SHOT;
  const size = phone ? LANDING_PHONE_SHOT_SIZE : LANDING_SHOT_SIZE;
  const src = landingShotSrc(shot, i18n.language, theme);
  return (
    <Dialog onOpenChange={() => setZoomed(true)}>
      <figure className="landing-shot">
        <DialogTrigger className="landing-shot-trigger" aria-label={`${t("landing.image_expand")}: ${alt}`}>
          {/* eslint-disable-next-line @next/next/no-img-element -- pre-sized static-export screenshots */}
          <img src={src} srcSet={phone ? undefined : landingShotSrcSet(shot, i18n.language, theme)}
            sizes={phone ? undefined : showcase ? LANDING_SHOWCASE_SIZES : LANDING_TOUR_SIZES}
            alt={alt} width={size.width} height={size.height}
            loading={eager ? "eager" : "lazy"} fetchPriority={eager ? "high" : undefined} decoding="async" />
          {!showcase && <span className="landing-shot-hint">{t("landing.image_expand")}</span>}
        </DialogTrigger>
      </figure>
      <DialogPortal>
        <DialogBackdrop className="landing-image-backdrop" />
        <DialogContent className="landing-image-viewer">
          <header className="landing-image-toolbar">
            <DialogTitle className="landing-image-title">{alt}</DialogTitle>
            <button type="button" className="landing-image-control landing-image-zoom" onClick={() => setZoomed(!zoomed)}>
              {t(zoomed ? "landing.image_fit" : "landing.image_original")}
            </button>
            <DialogClose className="landing-image-control">{t("landing.image_close")}</DialogClose>
          </header>
          <p className="landing-image-help">{t("landing.image_pan")}</p>
          <div className="landing-image-scroll" tabIndex={0} role="region" aria-label={t("landing.image_pan")}
            ref={(node) => { if (node && zoomed) node.scrollLeft = (node.scrollWidth - node.clientWidth) / 2; }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- full-resolution screenshot loaded on open */}
            <img className={zoomed ? "is-zoomed" : undefined} src={src} alt={alt}
              width={size.width} height={size.height} />
          </div>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  );
}
