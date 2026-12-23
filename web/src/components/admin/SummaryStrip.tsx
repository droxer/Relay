import type { ReactNode } from "react";
import styles from "./SummaryStrip.module.css";

type SummaryStripProps = {
  role: "region" | "list";
  "aria-label": string;
  children: ReactNode;
};

/** Four Channel metrics or setup checks, arranged in pairs on a phone. */
export function SummaryStrip(props: SummaryStripProps) {
  return <div className={styles.strip} {...props} />;
}
