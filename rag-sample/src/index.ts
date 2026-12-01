import { GoogleGenAI, type EmbedContentResponse } from "@google/genai";
import dotenv from "dotenv";
import { readFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

// 環境変数の読み込み
dotenv.config();
const LLM_MODEL_EMBEDDED = process.env.LLM_MODEL_EMBEDDED ?? "gemini-embedding-2";
const LLM_MODEL_GENERATED = process.env.LLM_MODEL_GENERATED ?? "gemini-2.5-flash";
const DEFAULT_DOCUMENT_PATH = "resources/work-rules.context.txt";
const DEFAULT_PROMPT_PATH = "resources/work-rules.prompt.txt";
const RETRIEVAL_TOP_N = 2;
const RELATIVE_SCORE_MARGIN = 0.05;
type PromptOption = {
  label: string;
  query: string;
};

type InstructionOption = {
  label: string;
  content: string;
};

type ScoredContent = {
  doc: string;
  score: number;
};

async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY が設定されていません。.env を確認してください。");
  }
  const ai = new GoogleGenAI({ apiKey });

  const instructionPath = process.argv[2] ?? "";
  const documentPath = resolveDocumentPath(process.argv[3]);
  const promptPath = resolvePromptPath(process.argv[4]);

  // Instructionファイルの読み込みおよび選択
  const instruction = instructionPath
    ? await selectInstruction(await loadInstructionsFromFile(instructionPath))
    : "";

  // ドキュメントのベクトル化
  const documents = await loadDocumentsFromFile(documentPath);
  const vectorizedDoc: number[][] = await embedAndVectorizedContents(
    ai,
    LLM_MODEL_EMBEDDED,
    documents,
  );

  // クエリのベクトル化
  const prompts = await loadPromptsFromFile(promptPath);
  const query = await selectPrompt(prompts);
  const vectorizedQuery: number[] = await embedAndVectorizedContent(ai, LLM_MODEL_EMBEDDED, query);

  // 類似度計算
  const scoredContents: ScoredContent[] = documents.map((doc, index) => {
    const score = cosineSimilarity(vectorizedQuery, vectorizedDoc[index]);
    return { doc, score };
  });

  // 類似度検索（関連度の高いドキュメント抽出）
  const selectedContents = selectRelevantContents(
    scoredContents,
    RETRIEVAL_TOP_N,
    RELATIVE_SCORE_MARGIN,
  );
  const retrievedContext = serialSortedContents(selectedContents);

  // LLMにコンテキストを渡して回答生成
  const prompt = `
以下のInstructionおよびコンテキストに基づいて回答してください。

Instruction:
${instruction}

コンテキスト（背景情報）:
${retrievedContext}

質問:
${query}`;

  const response = await ai.models.generateContent({
    model: LLM_MODEL_GENERATED,
    contents: prompt,
  });
  console.log(`【LLMの回答】:\n${response.text}`);
  logRetrievalDebugInfo({
    documentPath,
    instructionPath,
    promptPath,
    query,
    scoredContents,
    selectedContents,
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(console.error);
}

/**
 * ドキュメントファイルの解決
 *
 * @param inputPath 実行引数で受け取るファイルパス
 * @returns 絶対パス
 */
function resolveDocumentPath(inputPath?: string): string {
  return path.resolve(process.cwd(), inputPath ?? DEFAULT_DOCUMENT_PATH);
}

/**
 * プロンプトファイルの解決
 *
 * @param inputPath 実行引数で受け取るファイルパス
 * @returns 絶対パス
 */
function resolvePromptPath(inputPath?: string): string {
  return path.resolve(process.cwd(), inputPath ?? DEFAULT_PROMPT_PATH);
}

/**
 * ドキュメントファイルを空行区切りでチャンクに分割して読み込む
 *
 * @param documentPath ドキュメントファイルパス
 * @returns ドキュメントチャンク配列
 */
async function loadDocumentsFromFile(documentPath: string): Promise<string[]> {
  const content = await readFile(documentPath, "utf-8");
  const documents = content
    .split(/\r?\n\s*\r?\n+/)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0);

  if (documents.length === 0) {
    throw new Error(`ドキュメントが存在しません: ${documentPath}`);
  }

  return documents;
}

/**
 * プロンプトファイルを空行区切りで読み込む
 *
 * @param promptPath プロンプトファイルパス
 * @returns プロンプト配列
 */
async function loadPromptsFromFile(promptPath: string): Promise<PromptOption[]> {
  const prompts = (await readFile(promptPath, "utf-8"))
    .split(/\r?\n\s*\r?\n+/)
    .map((prompt) => parsePromptBlock(prompt))
    .filter((prompt): prompt is PromptOption => prompt !== "");

  if (prompts.length === 0) {
    throw new Error(`プロンプトが存在しません: ${promptPath}`);
  }

  return prompts;
}

/**
 * プロンプト一覧から1件選択する
 *
 * @param prompts プロンプト配列
 * @returns 選択されたプロンプト
 */
async function selectPrompt(prompts: PromptOption[]): Promise<string> {
  if (prompts.length === 1) {
    return prompts[0].query;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const promptList = prompts.map((prompt, index) => `${index + 1}: ${prompt.label}`).join("\n");

    while (true) {
      const answer = await rl.question(
        `プロンプトを選択してください。\n${promptList}\n\n番号を入力してください: `,
      );
      const selectedIndex = Number.parseInt(answer.trim(), 10) - 1;

      if (selectedIndex >= 0 && selectedIndex < prompts.length) {
        return prompts[selectedIndex].query;
      }

      console.log("無効な番号です。表示された番号を入力してください。\n");
    }
  } finally {
    rl.close();
  }
}

/**
 * Instructionファイルを空行区切りで読み込む
 *
 * @param instructionPath Instructionファイルパス
 * @returns Instruction配列
 */
export async function loadInstructionsFromFile(
  instructionPath: string,
): Promise<InstructionOption[]> {
  const instructions = (await readFile(instructionPath, "utf-8"))
    .split(/\r?\n\s*\r?\n+/)
    .map((instruction) => parseInstructionBlock(instruction))
    .filter((instruction): instruction is InstructionOption => instruction !== "");

  if (instructions.length === 0) {
    throw new Error(`Instructionが存在しません: ${instructionPath}`);
  }

  return instructions;
}

/**
 * Instruction一覧から1件選択する
 *
 * @param instructions Instruction配列
 * @returns 選択されたInstruction本文
 */
async function selectInstruction(instructions: InstructionOption[]): Promise<string> {
  if (instructions.length === 1) {
    return instructions[0].content;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const instructionList = instructions
      .map((instruction, index) => `${index + 1}: ${instruction.label}`)
      .join("\n");

    while (true) {
      const answer = await rl.question(
        `Instructionを選択してください。\n${instructionList}\n\n番号を入力してください: `,
      );
      const selectedIndex = Number.parseInt(answer.trim(), 10) - 1;

      if (selectedIndex >= 0 && selectedIndex < instructions.length) {
        return instructions[selectedIndex].content;
      }

      console.log("無効な番号です。表示された番号を入力してください。\n");
    }
  } finally {
    rl.close();
  }
}

/**
 * プロンプトブロックを表示名と本文に分解する
 *
 * 1行目を表示名、2行目以降を本文として扱う。
 * 1行しかない場合は表示名と本文に同じ値を使う。
 *
 * @param promptBlock プロンプトブロック
 * @returns 表示名と本文
 */
export function parsePromptBlock(promptBlock: string): PromptOption | "" {
  const normalizedBlock = promptBlock.trim();
  if (normalizedBlock.length === 0) {
    return "";
  }

  const lines = normalizedBlock
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return "";
  }

  const [label, ...queryLines] = lines;
  const query = queryLines.length > 0 ? queryLines.join("\n") : label;
  return { label, query };
}

/**
 * Instructionブロックを表示名と本文に分解する
 *
 * 表示名は先頭行を使用し、本文はブロック全体をそのまま使用する。
 *
 * @param instructionBlock Instructionブロック
 * @returns 表示名と本文
 */
export function parseInstructionBlock(instructionBlock: string): InstructionOption | "" {
  const normalizedBlock = instructionBlock.trim();
  if (normalizedBlock.length === 0) {
    return "";
  }

  const firstLine = normalizedBlock.split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine.length === 0) {
    return "";
  }

  return {
    label: firstLine,
    content: normalizedBlock,
  };
}

/**
 * コンテンツの埋め込み
 *
 * @param model Embeddingモデル名
 * @param content Embed対象の文字列
 * @returns {@link EmbedContentResponse}
 */
async function embedContent(
  ai: GoogleGenAI,
  model: string,
  content: string,
): Promise<EmbedContentResponse> {
  return await ai.models.embedContent({ model, contents: content });
}

/**
 * コンテンツの埋め込みおよびベクトル化
 *
 * @param model Embeddingモデル名
 * @param content Embed対象の文字列
 * @returns 埋め込みベクトル
 */
async function embedAndVectorizedContent(
  ai: GoogleGenAI,
  model: string,
  content: string,
): Promise<number[]> {
  return extractValues(await embedContent(ai, model, content));
}

/**
 * コンテンツリストの埋め込みおよびベクトル化
 *
 * @param model Embeddingモデル名
 * @param contents Embed対象の文字列配列
 * @returns 埋め込みベクトル
 */
async function embedAndVectorizedContents(
  ai: GoogleGenAI,
  model: string,
  contents: string[],
): Promise<number[][]> {
  const res = await Promise.all(
    contents.map(async (doc) => {
      return await embedAndVectorizedContent(ai, model, doc);
    }),
  );
  return res;
}

/**
 * コサイン類似度の計算
 *
 * @param v1 ベクトル1
 * @param v2 ベクトル2
 * @returns コサイン類似度 (0〜1)
 */
export function cosineSimilarity(v1: number[], v2: number[]): number {
  const dotProduct = v1.reduce((sum, a, idx) => sum + a * v2[idx], 0);
  const mag1 = Math.sqrt(v1.reduce((sum, a) => sum + a * a, 0));
  const mag2 = Math.sqrt(v2.reduce((sum, b) => sum + b * b, 0));
  if (!mag1 || !mag2) return 0;
  return dotProduct / (mag1 * mag2);
}

/**
 * レスポンスのあらゆる構造から確実に number[] を抽出するヘルパー関数
 *
 * @param res 埋め込みレスポンス
 * @returns 埋め込みベクトル
 */
function extractValues(res: EmbedContentResponse): number[] {
  if (
    !res ||
    !res.embeddings ||
    !res.embeddings[0].values ||
    res.embeddings[0].values.length === 0
  ) {
    throw new Error("コンテンツの埋め込みに失敗しました");
  }
  return res.embeddings[0].values;
}

/**
 * 類似度検索
 *
 * Top Nと相対閾値のAND条件で関連チャンクを選択する。
 *
 * @param scoredContents スコア付きドキュメント配列
 * @param topN 取得する上位件数
 * @param relativeScoreMargin top1からの許容差分
 * @returns 選択されたスコア付きドキュメント配列
 */
export function selectRelevantContents(
  scoredContents: ScoredContent[],
  topN: number,
  relativeScoreMargin: number,
): ScoredContent[] {
  if (scoredContents.length === 0) {
    throw new Error("ドキュメントが存在しません");
  }

  // const sortedContents = [...scoredContents].sort((a, b) => b.score - a.score);
  // const topContents = sortedContents.slice(0, topN);
  // const topScore = topContents[0].score;
  // const relativeThreshold = topScore - relativeScoreMargin;
  // const filteredContents = topContents.filter((item) => item.score >= relativeThreshold);
  const topContents = [...scoredContents].sort((a, b) => b.score - a.score).slice(0, topN);
  const filteredContents = topContents.filter(
    (item) => item.score >= topContents[0].score - relativeScoreMargin,
  );

  return filteredContents;
}

type RetrievalDebugInfo = {
  documentPath: string;
  instructionPath: string;
  promptPath: string;
  query: string;
  scoredContents: ScoredContent[];
  selectedContents: ScoredContent[];
};

function logRetrievalDebugInfo({
  documentPath,
  instructionPath,
  promptPath,
  query,
  scoredContents,
  selectedContents,
}: RetrievalDebugInfo): void {
  const selectedDocs = new Set(selectedContents.map((content) => content.doc));
  const scoreLines = [...scoredContents]
    .sort((a, b) => b.score - a.score)
    .map(
      (content, index) =>
        `${index + 1}. ${content.doc.split(/\r?\n/, 1)[0]}: score=${content.score.toFixed(4)} ${selectedDocs.has(content.doc) ? "selected" : "excluded"}`,
    );

  console.log(`
--- debug info ---
embedding model: ${LLM_MODEL_EMBEDDED}
generated model: ${LLM_MODEL_GENERATED}
retrieval: topN=${RETRIEVAL_TOP_N}, top1 score margin=${RELATIVE_SCORE_MARGIN}
instruction: ${instructionPath || "なし"}
document: ${documentPath}
prompt: ${promptPath}
query: ${query}
chunk scores:
${scoreLines.join("\n")}
`);
}
/**
 * 関連チャンクをシリアライズして文字列化する
 *
 * @param contents スコア付きドキュメント配列
 * @returns シリアライズされた文字列
 */
export function serialSortedContents(contents: ScoredContent[]): string {
  return contents
    .map((item, index) => `[Chunk ${index + 1} / score=${item.score.toFixed(4)}]\n${item.doc}`)
    .join("\n\n---\n\n");
}
