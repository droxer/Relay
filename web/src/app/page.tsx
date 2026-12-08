import { RelayEntry } from "../components/RelayEntry";
import { LandingPreview } from "../components/landing/LandingPreview";

export default function Page() {
  return <RelayEntry landingPreview={<LandingPreview />} />;
}
