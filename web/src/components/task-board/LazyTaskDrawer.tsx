"use client";

import { lazy, Suspense, type ComponentProps } from "react";
import { Spinner } from "../ui/spinner";

const Editor = lazy(() => import("./TaskDrawer").then(module => ({ default: module.TaskDrawer })));

export function TaskDrawer(props: ComponentProps<typeof Editor>) {
  return <Suspense fallback={<Spinner className="fixed top-1/2 right-8" />}><Editor {...props} /></Suspense>;
}
