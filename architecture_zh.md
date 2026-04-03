# GitHub 推荐引擎 - X-Standard 2026 架构协议 (v3.5)

本文件详述了 100% 忠实于 2026 年 X (Twitter) 开源算法规范的发现管线、排序模型及反馈机制。

## 1. 架构逻辑全景 (The 2026 Flow)

```mermaid
graph TD
    subgraph "Sourcing (召回层)"
        A1["Starred/自有仓库"] --> P["Grok 用户画像"]
        A2["关注图谱"] --> T["Thunder 引擎 (内网)"]
        A3["语义/相似度"] --> PH["Phoenix 引擎 (外网)"]
    end

    subgraph "HomeMixer (调度中枢)"
        T & PH --> HM["HomeMixer 混合与去重"]
        HM --> LR["Light Ranker (参与度概率预测)"]
        LR --> HR["Heavy Ranker (Grok-Transformer 精排)"]
        
        subgraph "Light Ranker 逻辑 (预估点击)"
            M1["Log-Popularity (热度)"]
            M2["Recency Decay (新鲜度衰减)"]
            M3["Alignment Bonus (画像契合)"]
            M1 & M2 & M3 --> Score["初步兴趣分"]
        end
    end

    subgraph "反馈闭环"
        UI["GitHub 界面"] -- "交互" --> SB["实时兴趣加成"]
        SB -- "12x 点击偏置" --> LR
    end
```

## 2. 核心组件 (2026 标准)

### 2.1 Thunder & Phoenix Engine
- **Thunder (In-Network)**: 基于社交图谱，打捞你关注的开发者正在互动的项目。
- **Phoenix (Out-of-Network)**: 基于语义匹配和全局趋势，打破信息茧房。

### 2.2 HomeMixer & Ranking
- **HomeMixer**: 负责将 Thunder 和 Phoenix 的候选者进行初步融合，并执行全局去重。
- **Light Ranker**: 快速预测用户的参与概率（Engagement Probability），决定哪些项目能进入精排。
- **Heavy Ranker**: 我们的 AI 层，扮演 X 架构中最重要的 **Grok-Standard Transformer** 角色，进行深度语义筛选。

---

## 3. 架构演进建议 (补全 X 核心)
- **Vector Embedding**: 引入向量化检索，进一步强化 Phoenix 引擎的语义发现。
- **Dwell Time Tracking**: 监控用户的停留时间，模拟 X 的深度参与度预测。
