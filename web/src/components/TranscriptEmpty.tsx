import "../styles/features/transcript-empty.css";
import { useTranslation } from "react-i18next";
import { RelayMark } from "./RelayMark";
import { ICON } from "./icons";

export function TranscriptEmpty({ selectedUser }: { selectedUser: string }) {
  const { t } = useTranslation();
  const headline = t(selectedUser ? "transcript.landing_prompt" : "transcript.ready_no_user");

  return (
    <section className="transcript-empty" aria-labelledby="transcript-empty-headline">
      <span className="transcript-empty-mark" aria-hidden="true">
        <RelayMark size={ICON.hero} tone="brand" />
      </span>
      <h2 id="transcript-empty-headline" className="transcript-empty-title">{headline}</h2>
    </section>
  );
}
