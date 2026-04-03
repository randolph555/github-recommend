# GitHub Recommendation Engine - X-Standard 2026 Architecture (v3.5)

This document details the recommendation pipeline, ranking models, and feedback loops, strictly aligned with the January 2026 `xai-org/x-algorithm` open-source release.

## 1. Architectural Pipeline (The 2026 Flow)

```mermaid
graph TD
    subgraph "Candidate Sourcing"
        A1["Starred/Own Repos"] --> P["Grok User Persona"]
        A2["Following Graph"] --> T["Thunder Engine (In-Network)"]
        A3["Similarity Graph"] --> PH["Phoenix Engine (Out-of-Network)"]
    end

    subgraph "HomeMixer (Orchestration)"
        T & PH --> HM["HomeMixer Merging & Deduplication"]
        HM --> LR["Light Ranker (Engagement Proxy)"]
        LR --> HR["Heavy Ranker (Grok-Transformer Phase)"]
        
        subgraph "Light Ranker Logic"
            M1["Log-Popularity"]
            M2["Recency Decay"]
            M3["Alignment Bonus"]
            M1 & M2 & M3 --> Score["Home Score"]
        end
    end

    subgraph "Feedback Loop"
        UI["GitHub UI"] -- "Interaction" --> SB["Session Boost"]
        SB -- "Click Bias" --> LR
    end
```

## 2. Core Components (2026 Baseline)

### 2.1 Thunder & Phoenix Engine
- **Thunder (In-Network)**: Sources content from your trusted graph (people you follow), prioritizing high-fidelity engagement signals.
- **Phoenix (Out-of-Network)**: Discovers content via semantic similarity and global momentum to ensure serendipity.

### 2.2 HomeMixer & Ranking Layers
- **HomeMixer**: The central Rust/Python orchestration logic that merges independent sourcing streams into a unified buffer.
- **Light Ranker**: A high-performance heuristic model that predicts the probability of engagement for 300+ candidates.
- **Heavy Ranker**: Our AI layer acting as the **Grok-Standard Transformer**, performing deep-context filtering on the Top 20 candidates.

---

## 3. Future Roadmap
- **Vector Embedding**: Integration of embedding-based retrieval for Phoenix to enhance semantic discovery.
- **Dwell Time Analysis**: Incorporating viewing duration as a prediction signal.

---

## 3. Critical Limitations & Future Roadmap

| Limitation | Technical Impact | Proposed Solution |
| :--- | :--- | :--- |
| **Keyword Limit** | Misses innovative projects with poor SEO. | Implement **Vector Embeddings (Vector DB)** for semantic search. |
| **Short-term Memory** | `sessionBoost` clears on refresh. | Persist session intent to `GM_Storage` with TTL. |
| **Single-point LLM** | Fine-ranking can be slow/expensive. | Implement **Distilled Local Ranking Model** for faster edge sorting. |
| **Diversity Drain** | System can become too specialized. | Implement **Serendipity Index** (Entropy-based exploration). |
