"use client";

import {
  type CSSProperties,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { SidebarRight } from "@/components/SidebarRight";
import { chatSidebarWidthCss } from "@/components/chat-sidebar-width";
import { cn } from "@/utils";

const SideNav = dynamic(() =>
  import("@/components/SideNav").then((mod) => mod.SideNav),
);
const CrispWithNoSSR = dynamic(() => import("@/components/CrispChat"), {
  ssr: false,
});

function ContentWrapper({ children }: { children: React.ReactNode }) {
  const { state } = useSidebar();
  const pathname = usePathname();
  const isAssistantRoute = pathname?.includes("/assistant");
  const isMailRoute = pathname?.includes("/mail");
  const [shouldLoadCrisp, setShouldLoadCrisp] = useState(!isMailRoute);
  useEffect(() => {
    if (!isMailRoute) setShouldLoadCrisp(true);
  }, [isMailRoute]);
  const isRightSidebarOpen =
    !isAssistantRoute && state.includes("chat-sidebar");

  const hasMobileHeader = !isAssistantRoute && !isMailRoute;

  return (
    <div
      className={cn(
        "min-w-0 flex-1 transition-all duration-200 ease-linear",
        isRightSidebarOpen && "lg:mr-[--chat-sidebar-width]",
      )}
    >
      <SidebarInset
        className={cn(
          // clip, not hidden: hidden makes this a scroll container, which
          // stops sticky descendants from sticking to the page scroll
          "overflow-clip bg-background max-w-full",
          hasMobileHeader && "pt-9",
          // The mail page fills the viewport and scrolls its thread list
          // internally, so layout banners shrink it instead of overflowing
          isMailRoute && "h-svh pt-[var(--mail-account-tabs-height,0px)]",
        )}
      >
        {children}
      </SidebarInset>
      {shouldLoadCrisp ? (
        <Suspense>
          <CrispWithNoSSR />
        </Suspense>
      ) : null}
    </div>
  );
}

export function SideNavWithTopNav({
  children,
  defaultOpen,
  feedbackEnabled,
  chatSidebarWidth,
}: {
  children: React.ReactNode;
  defaultOpen: boolean;
  feedbackEnabled: boolean;
  chatSidebarWidth: number;
}) {
  const pathname = usePathname();
  // Dragging writes straight to the CSS variable the chat panel and the page
  // margin beside it both read, rather than re-rendering the app on every
  // pointer move.
  const frameRef = useRef<HTMLDivElement>(null);
  const setChatSidebarWidth = useCallback((width: number) => {
    frameRef.current?.style.setProperty(
      "--chat-sidebar-width",
      chatSidebarWidthCss(width),
    );
  }, []);

  if (!pathname) return null;

  const isAssistantRoute = pathname.includes("/assistant");
  // The mail screen ships its own sidebar, so this one would be a second copy.
  const isMailRoute = pathname.includes("/mail");

  // Ugly code. May change the onboarding path later so we don't need to do this.
  // Only return children for the onboarding or onboarding-brief pages: /[emailAccountId]/onboarding or /[emailAccountId]/onboarding-brief
  const segments = pathname.split("/").filter(Boolean);
  if (
    segments.length === 2 &&
    (segments[1] === "onboarding" || segments[1] === "onboarding-brief")
  )
    return children;

  return (
    <SidebarProvider
      ref={frameRef}
      style={
        {
          "--chat-sidebar-width": chatSidebarWidthCss(chatSidebarWidth),
        } as CSSProperties
      }
      defaultOpen={defaultOpen ? ["left-sidebar"] : []}
      sidebarNames={["left-sidebar", "chat-sidebar"]}
      keyboardShortcutName="left-sidebar"
    >
      {/* Mail supplies its own sidebar and trigger for this shared state, so
          the global navigation and its mobile header would be duplicates. */}
      {!isMailRoute && (
        <>
          <MobileHeader />
          <SideNav name="left-sidebar" feedbackEnabled={feedbackEnabled} />
        </>
      )}
      <ContentWrapper>{children}</ContentWrapper>
      {!isAssistantRoute ? (
        <SidebarRight name="chat-sidebar" onResize={setChatSidebarWidth} />
      ) : null}
    </SidebarProvider>
  );
}

function MobileHeader() {
  return (
    <header className="pointer-events-none fixed top-0 left-0 right-0 z-50 h-9 md:hidden">
      <div className="flex h-full items-center px-4">
        <SidebarTrigger
          name="left-sidebar"
          className="pointer-events-auto size-6"
        />
      </div>
    </header>
  );
}
