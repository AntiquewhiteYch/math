# AI 错题变式出题系统｜四个 AI 节点 Schema 与 Prompt

-   版本：V0.1（完整工作流开发基线）
-   日期：2026-12-22
-   用途：供后端工作流实现、模型 API 调用及后续整体联调使用

> 本文档定义四个 AI 节点的输出结构、字段含义和 Prompt
> 初稿。它们是第一版开发基线，不代表模型效果已经验证。完整工作流跑通后，再使用真实错题统一评测和调整
> Prompt。

------------------------------------------------------------------------

## 0. 通用约定

### 0.1 四个节点

1.  原题识别与分析
2.  变式策略决策
3.  变式题生成
4.  独立质量校验

### 0.2 数据传递原则

-   每个节点返回结构化 JSON。
-   后端负责调用模型、解析返回值、按 Schema
    校验，并把上游结果组装成下游输入。
-   JSON Schema 定义输出结构；Prompt 定义模型任务、角色和行为约束。
-   模型支持 Structured Outputs 时，可将对应 Schema 传入模型
    API；不支持时，要求模型输出 JSON，并由后端校验。
-   后端不能只依赖模型自称"校验通过"，必须执行结构校验，并保留业务校验结果。
-   下游节点只接收完成当前节点所需的上下文，不直接拼接全部聊天历史。

### 0.3 通用枚举

难度： - `基础` - `中等` - `提高`

变式策略： - `A`：改变数字 - `B`：改变场景 - `C`：改变条件 -
`D`：改变解题切入点

校验状态： - `pass`：通过 - `fail`：不通过 -
`warning`：存在非关键问题或需要教师留意

严重程度： - `critical`：关键问题，不可作为合格题目展示 -
`major`：明显影响题目质量，需要修正或重新生成 -
`minor`：非关键问题，可在提示教师后由教师判断

------------------------------------------------------------------------

# 1. 节点一：原题识别与分析

## 1.1 节点职责

一次模型调用完成题目识别与分析。只分析题目本身，不推断学生为什么做错，也不推断学生能力短板。

输入可以是图片或文本。无法可靠识别的信息允许为空或标记不确定，不得猜测补全。

## 1.2 输出 JSON 示例

``` json
{
  "recognition_status": "complete",
  "question_text": "某商店出售笔记本和钢笔，已知……求……",
  "subject": "数学",
  "grade": "初中",
  "question_type": "一元一次方程应用题",
  "core_knowledge": [
    "一元一次方程",
    "等量关系"
  ],
  "auxiliary_knowledge": [
    "代数式表示"
  ],
  "solution_approach": "根据题目中的数量关系建立等量关系，再列一元一次方程求解。",
  "difficulty": "基础",
  "original_explanation": "先设未知数，再根据题目条件列出方程并求解。",
  "uncertainties": []
}
```

## 1.3 字段含义

  ----------------------------------------------------------------------------------------------------------------------
  字段                     类型            必填     含义
  ------------------------ ------------ ----------- --------------------------------------------------------------------
  `recognition_status`     string           是      识别状态：`complete` 完整、`partial` 部分识别、`unreadable` 无法识别

  `question_text`          string           是      识别出的完整题目文本；无法识别时返回已识别部分或空字符串

  `subject`                string           是      学科名称；无法确定时使用空字符串

  `grade`                  string /         是      学段或年级；不确定时为 `null`，不要猜测
                           null                     

  `question_type`          string /         是      题型；不确定时为 `null`
                           null                     

  `core_knowledge`         string\[\]       是      核心考点列表，按重要性排序，第一项为最核心考点；无法判断时为空数组

  `auxiliary_knowledge`    string\[\]       是      辅助考点；没有则为空数组

  `solution_approach`      string /         是      原题主要解题思路；无法判断时为 `null`
                           null                     

  `difficulty`             string /         是      原题难度：基础、中等、提高；不确定时为 `null`
                           null                     

  `original_explanation`   string /         是      原题简要解析；无法可靠给出时为 `null`
                           null                     

  `uncertainties`          string\[\]       是      识别或分析中不确定、缺失、模糊的内容；没有则为空数组
  ----------------------------------------------------------------------------------------------------------------------

**补充约定：** - `grade`
暂时采用自由文本，例如"小学五年级""初中""初中八年级"；后续有必要再统一枚举。 -
如果题目含图形，`question_text`
应描述能可靠识别的图形信息；无法确认的图形条件写入 `uncertainties`。 -
`recognition_status` 为 `unreadable`
时，后端应暂停后续节点并提示教师重新上传或手动输入。 - `partial`
是否允许继续流程，由后端根据关键字段是否齐全决定；关键条件不清楚时应先让教师确认。

## 1.4 JSON Schema

``` json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "QuestionAnalysis",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "recognition_status": {
      "type": "string",
      "enum": ["complete", "partial", "unreadable"],
      "description": "题目识别状态"
    },
    "question_text": {
      "type": "string",
      "description": "识别出的完整题目文本；无法识别时为空字符串或已识别部分"
    },
    "subject": {
      "type": "string",
      "description": "学科名称；不确定时为空字符串"
    },
    "grade": {
      "type": ["string", "null"],
      "description": "学段或年级；不确定时为 null"
    },
    "question_type": {
      "type": ["string", "null"],
      "description": "题型；不确定时为 null"
    },
    "core_knowledge": {
      "type": "array",
      "items": { "type": "string" },
      "description": "核心考点，按重要性排序，第一项为最核心考点"
    },
    "auxiliary_knowledge": {
      "type": "array",
      "items": { "type": "string" },
      "description": "辅助考点"
    },
    "solution_approach": {
      "type": ["string", "null"],
      "description": "原题主要解题思路"
    },
    "difficulty": {
      "type": ["string", "null"],
      "enum": ["基础", "中等", "提高", null],
      "description": "原题难度"
    },
    "original_explanation": {
      "type": ["string", "null"],
      "description": "原题简要解析"
    },
    "uncertainties": {
      "type": "array",
      "items": { "type": "string" },
      "description": "无法确认或识别不完整的信息"
    }
  },
  "required": [
    "recognition_status",
    "question_text",
    "subject",
    "grade",
    "question_type",
    "core_knowledge",
    "auxiliary_knowledge",
    "solution_approach",
    "difficulty",
    "original_explanation",
    "uncertainties"
  ]
}
```

## 1.5 Prompt：`analyze.md`

``` text
# Role
你是一名数学题目分析人员，熟悉小学、初中和高中数学知识体系。

# Task
根据用户提供的数学题目图片或文本，完成原题识别与分析，为后续变式题生成提供准确的基础信息。

# Analysis Requirements
1. 尽可能完整地识别题目内容，包括文字、数字、公式及可辨认的图形条件。
2. 判断题目所属学科、学段或年级、题型。
3. 提取核心考点和辅助考点，并将最核心的考点放在 core_knowledge 第一项。
4. 分析原题主要解题思路。
5. 判断原题难度，分为基础、中等、提高；无法可靠判断时返回 null。
6. 提供简要原题解析。

# Constraints
1. 只分析题目本身，不推测学生为什么做错，也不推断学生的知识薄弱点。
2. 不得把仅仅相关的知识点误判为核心考点。
3. 无法确定的信息允许为空或为 null，不得随意猜测。
4. 不得擅自补充原题中不存在的条件。
5. 如果图片模糊、公式无法识别或题目不完整，应在 uncertainties 中说明，并正确设置 recognition_status。
6. 对图形题，只描述能够可靠识别的图形信息；不能确认的条件不得自行推断。
7. 如果无法识别出可供分析的题目，recognition_status 返回 unreadable。

# Output
严格按照指定 JSON Schema 返回结果，不输出额外解释性文本。
```

------------------------------------------------------------------------

# 2. 节点二：变式策略决策

## 2.1 节点职责

根据原题内容、原题分析和教师当前有效要求，独立选择变式策略。策略节点只决定采用什么策略，不负责写出具体变式题。

## 2.2 输出 JSON 示例

``` json
{
  "target_difficulty": "基础",
  "selected_strategies": ["B"],
  "core_knowledge": [
    "一元一次方程"
  ],
  "reason": "原题主要考查一元一次方程应用。基础难度下优先改变应用场景，保留核心考点和主要解题思路，让学生在新情境中迁移运用。"
}
```

## 2.3 字段含义

  -----------------------------------------------------------------------------------------------------
  字段                    类型             必填      含义
  ----------------------- ------------ ------------- --------------------------------------------------
  `target_difficulty`     string            是       本次变式题目标难度：基础、中等、提高

  `selected_strategies`   string\[\]        是       选择的变式策略，可选择一种或多种；按主要程度排序

  `core_knowledge`        string\[\]        是       生成题目必须保持的核心考点，应与原题分析一致

  `reason`                string            是       简要说明为什么选择该策略，不要求输出详细改题步骤
  -----------------------------------------------------------------------------------------------------

## 2.4 JSON Schema

``` json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "VariantStrategy",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "target_difficulty": {
      "type": "string",
      "enum": ["基础", "中等", "提高"],
      "description": "本次变式题的目标难度"
    },
    "selected_strategies": {
      "type": "array",
      "minItems": 1,
      "uniqueItems": true,
      "items": {
        "type": "string",
        "enum": ["A", "B", "C", "D"]
      },
      "description": "选择的变式策略，可组合；按主要程度排序"
    },
    "core_knowledge": {
      "type": "array",
      "minItems": 1,
      "items": { "type": "string" },
      "description": "变式题必须保持的核心考点"
    },
    "reason": {
      "type": "string",
      "description": "策略选择理由"
    }
  },
  "required": [
    "target_difficulty",
    "selected_strategies",
    "core_knowledge",
    "reason"
  ]
}
```

## 2.5 Prompt：`strategy.md`

``` text
# Role
你是一名具有数学教学经验的教学设计人员，擅长根据题目考点和难度设计练习变化方向。

# Task
根据输入的原题内容、原题分析结果和教师当前有效要求，选择合适的变式策略，为后续题目生成节点提供决策依据。

# Strategy Definitions
- A：改变数字。保留原场景和主要解题结构，仅调整数字。该策略不应作为避免题目过于相似时的唯一变化。
- B：改变场景。更换应用情境，同时保持核心考点。
- C：改变条件。调整题目已知条件或数量关系。
- D：改变解题切入点。改变设问方式或主要解题思路，但保持核心考点。

# Default Strategy by Target Difficulty
- 基础：优先选择 B。
- 中等：优先考虑 B+C。
- 提高：优先考虑 B+C+D。

以上是默认策略，不是必须机械执行的规则。应结合原题特征判断是否适用。

# Decision Requirements
1. 核心考点必须与原题保持一致。
2. 结合教师当前有效要求确定目标难度；教师未指定时，默认保持原题难度。
3. 根据原题实际特征选择策略，不要为了套用默认组合而引入不必要的新知识点。
4. 教师明确提出的有效要求优先于默认策略。
5. 不要只选择 A 作为常规变式方案，避免生成仅替换数字的题目。
6. 只输出目标难度、策略组合、核心考点和简要理由，不输出详细改题步骤。

# Output
严格按照指定 JSON Schema 返回结果，不输出额外解释性文本。
```

**重要说明：**
目标难度默认保持原题难度，是本版为使策略节点可执行而采用的默认规则；教师提出明确难度要求时，以教师要求为准。

------------------------------------------------------------------------

# 3. 节点三：变式题生成

## 3.1 节点职责

根据原题、原题分析、策略决策、教师要求和当前任务内的纠错记录，生成一道变式题，并提供答案和解析。

## 3.2 输出 JSON 示例

``` json
{
  "question_text": "某文具店……（一道完整的新题）",
  "answer": "……",
  "explanation": "第一步……第二步……因此答案为……",
  "applied_strategies": ["B"],
  "generation_notes": "更换了应用场景，保留了一元一次方程这一核心考点。"
}
```

## 3.3 字段含义

  -------------------------------------------------------------------------------------------------------------
  字段                   类型             必填     含义
  ---------------------- ------------ ------------ ------------------------------------------------------------
  `question_text`        string            是      完整变式题题干，包含解题所需的全部条件

  `answer`               string            是      变式题标准答案

  `explanation`          string            是      清晰、可复核的解题过程和解析

  `applied_strategies`   string\[\]        是      生成时实际采用的策略，用于和策略节点决策对照

  `generation_notes`     string            是      简要说明实际变化点；若无法确认策略是否完全落实，应如实说明
  -------------------------------------------------------------------------------------------------------------

## 3.4 JSON Schema

``` json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "VariantQuestion",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "question_text": {
      "type": "string",
      "minLength": 1,
      "description": "完整变式题题干"
    },
    "answer": {
      "type": "string",
      "minLength": 1,
      "description": "标准答案"
    },
    "explanation": {
      "type": "string",
      "minLength": 1,
      "description": "解题过程和解析"
    },
    "applied_strategies": {
      "type": "array",
      "items": {
        "type": "string",
        "enum": ["A", "B", "C", "D"]
      },
      "description": "实际采用的变式策略"
    },
    "generation_notes": {
      "type": "string",
      "description": "简要说明题目变化点"
    }
  },
  "required": [
    "question_text",
    "answer",
    "explanation",
    "applied_strategies",
    "generation_notes"
  ]
}
```

## 3.5 Prompt：`generate.md`

``` text
# Role
你是一名熟悉当前题目学段和学科的数学教师，擅长设计能够帮助学生举一反三的练习题。

# Task
根据输入的原题、原题分析、变式策略、教师当前有效要求和当前任务内的纠错记录，生成一道高质量变式题，并提供标准答案和解析。

# Input Context
你将收到：
1. 原题内容。
2. 原题分析结果。
3. 变式策略决策结果。
4. 教师当前有效要求。
5. 当前任务内的历史纠错记录（可能为空）。

# Generation Requirements
1. 只生成一道变式题。
2. 保持原题核心考点一致。
3. 按策略决策结果进行有效变化，避免仅替换数字或做表面改写。
4. 题目难度符合目标难度。
5. 题目条件完整，表达清晰，确保存在合理且明确的解答。
6. 提供正确答案和可复核的解题过程。
7. 如题目涉及公式、符号或图形条件，应准确表达，不得遗漏必要信息。

# Constraints
1. 遵守教师当前有效要求。
2. 遵守当前任务内已经确认的纠错约束，避免重复出现已指出的问题。
3. 不得引入教师明确要求排除的知识点。
4. 不得为了增加变化而偏离核心考点。
5. 不得输出多道题或额外练习。
6. 如果输入信息存在关键缺失或相互冲突，无法可靠生成时，应在 generation_notes 中明确说明，不得自行编造条件。

# Output
严格按照指定 JSON Schema 返回结果，不输出额外解释性文本。
```

------------------------------------------------------------------------

# 4. 节点四：独立质量校验

## 4.1 节点职责

独立检查生成题目是否满足原始任务要求。校验节点必须同时参考原题、原题分析、策略、教师要求和生成结果，不能只看生成题本身。

## 4.2 输出 JSON 示例

``` json
{
  "checks": {
    "mathematical_correctness": {
      "status": "pass",
      "severity": "none",
      "issue": "",
      "suggestion": ""
    },
    "core_knowledge_consistency": {
      "status": "pass",
      "severity": "none",
      "issue": "",
      "suggestion": ""
    },
    "question_completeness": {
      "status": "pass",
      "severity": "none",
      "issue": "",
      "suggestion": ""
    },
    "variation_effectiveness": {
      "status": "warning",
      "severity": "minor",
      "issue": "场景发生变化，但整体解题结构与原题较为接近。",
      "suggestion": "教师可根据教学目标决定是否接受，或重新调整变式策略。"
    },
    "difficulty_alignment": {
      "status": "pass",
      "severity": "none",
      "issue": "",
      "suggestion": ""
    }
  },
  "overall_result": "warning",
  "display_decision": "display_with_warning",
  "failure_type": "none",
  "summary": "题目核心考点和数学结果符合要求，但变式程度一般，建议教师审核后决定是否采用。"
}
```

## 4.3 字段含义

### 顶层字段

  -----------------------------------------------------------------------------------------------------------
  字段                 类型          必填     含义
  -------------------- --------- ------------ ---------------------------------------------------------------
  `checks`             object         是      五项独立质量检查结果

  `overall_result`     string         是      整体结果：`pass`、`fail`、`warning`

  `display_decision`   string         是      展示决策：`display`、`display_with_warning`、`do_not_display`

  `failure_type`       string         是      主要失败类型，供后端路由修正或重新生成

  `summary`            string         是      对本次校验结果的简要总结
  -----------------------------------------------------------------------------------------------------------

### 每项检查的子字段

  -----------------------------------------------------------------------------------
  字段           类型               必填       含义
  -------------- ------------ ---------------- --------------------------------------
  `status`       string              是        `pass` 通过、`fail` 不通过、`warning`
                                               有提醒

  `severity`     string              是        `critical` 关键、`major` 明显、`minor`
                                               轻微

  `issue`        string              是        发现的问题；没有问题时为空字符串

  `suggestion`   string              是        建议的处理方向；没有问题时为空字符串
  -----------------------------------------------------------------------------------

### 五项检查键名

  -------------------------------------------------------------------------------------------
  JSON 字段                      检查内容
  ------------------------------ ------------------------------------------------------------
  `mathematical_correctness`     数学正确性：条件、推导、计算和答案是否正确

  `core_knowledge_consistency`   核心考点一致性：是否仍然考查原题核心考点

  `question_completeness`        题目完整性：条件是否充分、表述是否有歧义

  `variation_effectiveness`      变式有效性：是否真正产生有效变化，而非简单换数字或表面改写

  `difficulty_alignment`         难度合理性：是否符合目标难度
  -------------------------------------------------------------------------------------------

## 4.4 JSON Schema

``` json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "QuestionValidation",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "checks": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "mathematical_correctness": { "$ref": "#/$defs/checkItem" },
        "core_knowledge_consistency": { "$ref": "#/$defs/checkItem" },
        "question_completeness": { "$ref": "#/$defs/checkItem" },
        "variation_effectiveness": { "$ref": "#/$defs/checkItem" },
        "difficulty_alignment": { "$ref": "#/$defs/checkItem" }
      },
      "required": [
        "mathematical_correctness",
        "core_knowledge_consistency",
        "question_completeness",
        "variation_effectiveness",
        "difficulty_alignment"
      ]
    },
    "overall_result": {
      "type": "string",
      "enum": ["pass", "fail", "warning"]
    },
    "display_decision": {
      "type": "string",
      "enum": ["display", "display_with_warning", "do_not_display"]
    },
    "failure_type": {
      "type": "string",
      "enum": [
        "none",
        "mathematical_error",
        "core_knowledge_deviation",
        "incomplete_or_ambiguous",
        "variation_insufficient",
        "difficulty_mismatch",
        "multiple_issues"
      ]
    },
    "summary": {
      "type": "string"
    }
  },
  "required": [
    "checks",
    "overall_result",
    "display_decision",
    "failure_type",
    "summary"
  ],
  "$defs": {
    "checkItem": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "status": {
          "type": "string",
          "enum": ["pass", "fail", "warning"]
        },
        "severity": {
          "type": "string",
          "enum": ["critical", "major", "minor", "none"]
        },
        "issue": {
          "type": "string"
        },
        "suggestion": {
          "type": "string"
        }
      },
      "required": ["status", "severity", "issue", "suggestion"]
    }
  }
}
```

## 4.5 Prompt：`validate.md`

``` text
# Role
你是一名严谨、独立的数学题目审核人员。你的职责是检查变式题质量，不负责为生成结果辩护。

# Task
根据原题、原题分析、目标难度、变式策略、教师当前有效要求，以及生成的题目、答案和解析，独立判断生成结果是否满足任务要求。

# Validation Criteria

请分别检查以下五项：

1. 数学正确性
   - 题目条件是否自洽。
   - 推导和计算是否正确。
   - 标准答案是否正确。
   - 解析是否能支持给出的答案。

2. 核心考点一致性
   - 是否仍然考查原题核心考点。
   - 是否发生了实质性偏离。
   - 是否引入了不必要的新知识点，导致考查目标变化。

3. 题目完整性
   - 条件是否充分。
   - 是否存在歧义、矛盾或缺失条件。
   - 题目是否能够得到明确答案。

4. 变式有效性
   - 是否真正执行了所选变式策略。
   - 是否只是替换数字或做表面改写。
   - 与原题相比是否存在有效变化。

5. 难度合理性
   - 是否符合目标难度。
   - 是否因额外知识点或复杂条件导致难度明显偏离。

# Severity Rules

- critical：数学错误、核心考点严重偏离、题目条件不成立或严重歧义等关键问题。
- major：明显影响题目质量，需要修正或重新生成。
- minor：非关键问题，可提示教师判断。
- none：该项检查通过且没有发现问题。

# Decision Rules

1. 检查通过时，status 为 pass、severity 为 none，issue 和 suggestion 为空字符串。
2. 数学正确性、核心考点一致性或题目完整性存在 critical 问题时，display_decision 必须为 do_not_display。
3. 存在需要修正的 major 问题时，不应将题目作为正常合格结果展示。
4. 仅存在 minor 级别的变式或难度问题时，可以选择 display_with_warning。
5. 所有检查均通过时，overall_result 为 pass，display_decision 为 display。
6. 不要因为生成节点声称题目正确，就直接判定通过；必须独立检查。
7. 如果无法可靠判断某项，不得伪装成通过，应在 issue 中说明不确定性，并采用保守判断。

# Output
严格按照指定 JSON Schema 返回结果，不输出额外解释性文本。
```

------------------------------------------------------------------------

# 5. 后端处理约定：校验结果如何驱动工作流

校验节点输出的是结构化判断；真正的重试次数、流程跳转和最终展示由后端代码控制，不能完全交给模型决定。

建议第一版路由规则：

  校验结果               后端动作
  ---------------------- ------------------------------------------
  全部通过               展示题目
  只有 minor 级别提醒    带提示展示，教师审核
  答案或解析局部错误     优先调用修正流程，再次校验
  题目条件错误或歧义     尝试修正；失败后重新生成
  变式程度不足           调整策略或生成要求，再生成并校验
  核心考点偏离           重新进行策略决策，再生成并校验
  数学错误无法可靠修复   重新生成；达到重试上限后不展示为合格题目

第一版重试上限沿用此前讨论的初始方案： 1. 首次生成并校验。 2.
允许针对性修正一次。 3. 修正失败后允许重新生成一次。 4.
再次失败后停止自动重试，按错误严重程度兜底。

**重要：** `display_decision`
是模型建议，后端必须再执行业务规则。例如只要数学正确性为 critical
fail，就算模型错误地返回 `display`，后端也必须拦截。

------------------------------------------------------------------------

# 6. 当前四个节点的数据流

``` text
输入图片 / 文本
      |
      v
[节点一：原题识别与分析]
      |
      | QuestionAnalysis JSON
      v
[节点二：变式策略决策]
      |
      | VariantStrategy JSON
      v
[节点三：变式题生成]
      |
      | VariantQuestion JSON
      v
[节点四：独立质量校验]
      |
      | QuestionValidation JSON
      v
后端根据校验结果决定：
展示 / 带提示展示 / 修正 / 重新生成 / 不展示
```

## 7. 后续整体联调时重点观察什么

四个节点完成后，不单独以"JSON 能否返回"作为成功标准，还要检查完整链路：

1.  原题识别是否准确，核心考点是否抓对。
2.  策略选择是否符合原题特征和教师要求。
3.  生成节点是否真正执行了策略。
4.  生成题的数学正确性、考点一致性和变式程度如何。
5.  校验节点能否识别真实问题，而不是一味通过。
6.  失败修正和重新生成能否有效改善结果。
7.  整体生成耗时和模型调用成本是否可接受。

------------------------------------------------------------------------

## 8. 尚待整体联调确认的事项

以下内容先不在本版中复杂化，待完整工作流跑通后再根据实际问题调整：

-   年级字段是否细分为具体年级。
-   难度标准是否需要更明确的判定规则。
-   图形题的结构化表达方式。
-   模型 API 是否支持当前 JSON Schema 的全部特性。
-   是否需要程序化计算或其他方式辅助数学答案校验。
-   修正节点是否复用生成 Prompt，还是增加独立修正 Prompt。
-   校验结果的严重程度与后端路由规则是否需要细化。

本版的目标是形成可开发、可联调的统一起点，不追求在没有真实测试前把所有边界一次性设计完。
