import { readdirSync } from "fs";
import { basename, join } from "path";
import { pathToFileURL } from "url";

/**
 * commands/ 以下（種類別のサブフォルダを含む）にあるコマンドファイルの URL 一覧。
 * index.js（コマンドの登録）と deploy-commands.js（Discord への登録）が使う。
 *
 * 並びはフォルダに関係なくファイル名（= コマンド名）の順にする。
 * /help のオートコンプリートは読み込んだ順に先頭 25 件を出すため、フォルダ順にはしない。
 */
export function listCommandFiles(commandsDir) {
  return readdirSync(commandsDir, { recursive: true })
    .filter((f) => f.endsWith(".js"))
    .sort((a, b) => {
      const x = basename(a);
      const y = basename(b);
      return x < y ? -1 : x > y ? 1 : 0;
    })
    .map((f) => pathToFileURL(join(commandsDir, f)).href);
}
