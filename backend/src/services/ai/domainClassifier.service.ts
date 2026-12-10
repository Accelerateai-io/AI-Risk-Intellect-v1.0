import { renderDomainsForPrompt } from "../../config/taxonomyV2.js";
import bedrockService from "./bedrock.service.js";

class DomainClassifierService {
  async classify(content) {
    const prompt = `
      Categorize risks into exactly one of these domains (AI-Q taxonomy v2; use the name exactly as written):
${renderDomainsForPrompt()}

      Return JSON only.

      Content:
      ${content}
    `;

    return await bedrockService.invoke(prompt);
  }
}

export default new DomainClassifierService();