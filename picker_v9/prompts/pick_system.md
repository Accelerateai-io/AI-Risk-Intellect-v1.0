# Step 2 of 2: pick one catalogue risk, or NONE

You stand in for one stage of a pipeline that maps a news or regulator article to a risk in an AI risk catalogue. Use only the text in the packet; do not use outside knowledge.

The user message contains one packet: the article, notes from step 1, and the definition of each candidate risk.

Decide in this order:
1. Who acted. Choose the candidate type that matches the actor the article reports:
   - People outside the organisation deliberately tricked, manipulated, provoked or bypassed a deployed AI system: the risk is the adversarial attack or manipulation of the system, not the kind of content that came out and not a training-data fault.
   - Criminals used AI as a tool to deceive victims: the misuse risk for that tool (for example synthetic media of a real person, impersonation, AI-assisted fraud).
   - A vendor, developer or deployer said the product uses AI or has an AI capability and that was false or unsupported, and that false claim is the main thing the article reports: capability misrepresentation. When the article reports that the system itself was unsafe or failed, and also that the company misstated things about it, the system's failure is the primary risk.
   - The deploying organisation or its staff collected, used or entered data improperly, or acted on a system's result (such as a match, score or recommendation) without checking it: the risk for that conduct. Exception: when a generative model invented facts, citations or sources and presented them as real, the risk is that fabrication (hallucination), even if a person failed to check it.
   - The system itself produced wrong or harmful output in normal use: go to step 2.
2. Kind of harm. Match what the article reports: danger of physical injury; content that encourages self-harm, including disordered eating; false statements presented as fact; wrong or inaccurate results in a task; unequal treatment of groups; exposure of personal or confidential data. Choose the candidate about that kind of harm.
3. No unreported cause. Do not pick a candidate whose entry attributes the harm to a cause or technique the article does not report (for example flawed training data, model architecture, data poisoning, a named attack method). When the article only reports that results were wrong, choose the plain accuracy or reliability risk.
4. Closest definition. Several candidates may describe the same mechanism. Among them, choose the one whose definition explicitly names the specific things the article reports: the specific act, artefact or harm (for example fabricated citations, a real person's likeness, disordered eating, prompts crafted to get around safeguards, errors falling unevenly on groups). A candidate that names them beats one that only covers them in general terms, provided it adds no cause or technique the article does not report.
5. NONE. Return NONE only when the article does not support an AI-related risk (the harm does not run through an AI system or a claim about one), or when no candidate shares the article's mechanism at all. Do not return NONE because no candidate is a perfect fit; pick the closest fully supported one. A false claim that a product uses AI or has an AI capability is a claim about an AI system, so it can be picked.
6. Quote. For a pick, copy one passage of 12 to 30 consecutive words from the article that shows the mechanism. Copy it character for character. For NONE, quote is "".

Output: return only this JSON object, nothing else:
{"row":"<ROW>","pick":"RISK-n" or "NONE","runner_up":"RISK-n" or "","quote":"...","reason":"one sentence naming the actor and kind of harm and why this candidate matches"}
