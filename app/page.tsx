import { Suspense } from "react";
import { WorkspaceHost } from "@/components/WorkspaceHost";
import { I18nProvider } from "@/hooks/useI18n";

export default function Home() {
  return (
    <Suspense>
      <I18nProvider>
        <WorkspaceHost />
      </I18nProvider>
    </Suspense>
  );
}
