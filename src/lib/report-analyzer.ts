import { callGeminiJson } from "./ai-agent";
import { Functionality, ReportAnalysisResult } from "./demo-types";

interface RawReportAnalysis {
  summary?: string;
  technologies?: string[];
  functionalities?: Array<{
    id?: string;
    name?: string;
    description?: string;
    expectedBehaviour?: string;
    dependencies?: string[];
    userJourney?: string[];
    technologyDetails?: string[];
    implementationDetails?: string;
    demonstrationPriority?: "high" | "medium" | "low";
  }>;
}

/**
 * Analyses a detailed functionality report and extracts structured
 * functionality records without generating browser actions yet.
 */
export async function analyzeFunctionalityReport(
  reportContent: string,
  currentUrl: string
): Promise<ReportAnalysisResult> {
  const prompt = `
You are a senior software systems analyst for AutoDemo.ai.
Read the entire functionality report below for the website (${currentUrl}) and extract a structured inventory of its described functionalities.

REPORT CONTENT:
"""
${reportContent.slice(0, 40000)}
"""

INSTRUCTIONS:
1. Identify ALL user-facing and system functionalities described in the report.
2. Distinguish clearly between:
   - Functional information: What the website allows users to do.
   - Behavioural information: How a user interacts with the functionality (step-by-step userJourney and expectedBehaviour).
   - Implementation information: Reported internal working mechanisms, APIs, state management, database logic (keep in implementationDetails; do NOT turn pure backend internals into browser steps).
   - Technology information: Frameworks, libraries, databases, backend technologies (keep in technologyDetails and top-level technologies).
3. Identify dependencies between functionalities using exact functionality names or IDs.
4. Assign demonstrationPriority ("high", "medium", or "low") based on how suitable and important the feature is for visual browser demonstration.
5. Do NOT generate Playwright selectors or browser actions in this step.

Return ONLY a JSON object matching this exact schema:
{
  "summary": "Concise 1-2 sentence overview of the system",
  "technologies": ["Next.js", "PostgreSQL", "..."],
  "functionalities": [
    {
      "id": "func-1",
      "name": "Short clear functionality name",
      "description": "What this functionality does",
      "expectedBehaviour": "Observable UI/application behaviour when used",
      "dependencies": ["func-0"],
      "userJourney": ["Step 1...", "Step 2..."],
      "technologyDetails": ["React", "REST API"],
      "implementationDetails": "Report-provided backend/internal details",
      "demonstrationPriority": "high"
    }
  ]
}
`;

  const raw = await callGeminiJson<RawReportAnalysis>(prompt);

  const functionalities: Functionality[] = (raw.functionalities || []).map(
    (item, index) => {
      const priority =
        item.demonstrationPriority === "high" ||
        item.demonstrationPriority === "medium" ||
        item.demonstrationPriority === "low"
          ? item.demonstrationPriority
          : "medium";

      return {
        id: item.id?.trim() || `func-${index + 1}`,
        name: item.name?.trim() || `Functionality ${index + 1}`,
        description: item.description?.trim() || "",
        expectedBehaviour: item.expectedBehaviour?.trim() || "",
        dependencies: Array.isArray(item.dependencies)
          ? item.dependencies.map(String)
          : [],
        userJourney: Array.isArray(item.userJourney)
          ? item.userJourney.map(String)
          : [],
        technologyDetails: Array.isArray(item.technologyDetails)
          ? item.technologyDetails.map(String)
          : [],
        implementationDetails: item.implementationDetails?.trim() || "",
        demonstrationPriority: priority,
        verificationStatus: "pending",
        verificationEvidence: [],
      };
    }
  );

  if (functionalities.length === 0) {
    throw new Error(
      "Could not extract any functionalities from the provided report. Please include clearer feature descriptions."
    );
  }

  return {
    summary: raw.summary?.trim() || "Functionality report analyzed.",
    technologies: Array.isArray(raw.technologies)
      ? raw.technologies.map(String)
      : [],
    functionalities,
  };
}
