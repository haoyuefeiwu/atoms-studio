import { AtomsWorkspace } from "@/components/AtomsWorkspace";
import { listProjects } from "@/lib/db";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const initialProjects = listProjects(40);
  return <AtomsWorkspace initialProjects={initialProjects} />;
}
