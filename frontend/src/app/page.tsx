import { LandingPage } from "@/components/landing-page";
import { LanguageSwitcher } from "@/components/language-switcher";

export default function Home() {
  return <LandingPage languageControl={<LanguageSwitcher />} />;
}
