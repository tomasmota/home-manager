import { cloudProject } from "./cloud.ts";
import { decide, parseArgs, type Command, type Intent } from "./policy.ts";

const flags = "--project_id --project-id --configuration --location --format --dataset_id --job_id --job_property --bigqueryrc --flagfile" +
  " --apilog --quota_project_id --request_reason --trace --api --api_version --proxy_address --proxy_port --proxy_username --proxy_password" +
  " --destination_table --destination-table --destination_schema --destination_kms_key --label --reservation_id --connection_property" +
  " --parameter --external_table_definition --maximum_bytes_billed --max_rows --start_row --max_statement_results --job_timeout_ms" +
  " --schedule --target_dataset --udf_resource --min_completion_ratio --source_format --destination_format --schema --schema_update_option" +
  " --compression --field_delimiter --encoding -E -F --skip_leading_rows --quote --max_bad_records --null_marker --reference_file_schema_uri" +
  " --time_partitioning_type --time_partitioning_field --time_partitioning_expiration --range_partitioning --clustering_fields" +
  " --description --expiration --view --view_udf_resource --materialized_view --set_label --clear_label --template_suffix -x --source" +
  " --default_kms_key --default_partition_expiration --default_table_expiration --params --member --role --etag --add_tags --remove_tags";
const basic = ["--project_id", "--project-id", "--location", "-q", "--quiet"];
const uncertain: Intent = { risk: "ask", rule: "query-destination", reason: "BigQuery job or write destination cannot be determined" };

// Keep quoted identifiers distinct from keywords and never split a script at
// a semicolon in a comment, string (including triple quotes) or identifier.
function* statements(sql: string): Generator<string[]> {
  const token = /\s+|--[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'''|"""|[\w$]+(?:-[\w$]+)*|./gy;
  let words: string[] = [];
  for (let match; (match = token.exec(sql));) {
    const part = match[0];
    if (/^(?:\s|--|#)/.test(part)) continue;
    if (part.startsWith("/*")) {
      if (!part.endsWith("*/")) yield ["$"];
    } else if (part === ";") {
      if (words.length) yield words;
      words = [];
    } else if (/^['"`]/.test(part)) {
      let end = token.lastIndex;
      while (end < sql.length && !sql.startsWith(part, end)) end += sql[end] === "\\" ? 2 : 1;
      if (end >= sql.length) {
        yield ["$"];
        return;
      }
      token.lastIndex = end + part.length;
      words.push(sql.slice(match.index, token.lastIndex));
    } else {
      words.push(part.toLowerCase());
    }
  }
  if (words.length) yield words;
}

// CLI references use project:dataset.table; GoogleSQL also accepts a
// three-part path, with backticks around the whole path or individual parts.
function projectOf(name: string, parts: number): string | undefined {
  const path = /^(?:projects\/|gs:\/\/)([^/]+)/.exec(name);
  if (path) return path[1];
  const colon = name.indexOf(":");
  if (colon > 0) return name.slice(0, colon);
  const fields = name.split(".");
  if (fields.length >= parts) return fields[0];
  if (/[$\\*?{}]/.test(name.replace(/\$\d+$/, ""))) return "$";
}

type Write = (name: string | undefined, destructive?: boolean, parts?: number, appendOrCreate?: boolean) => Intent;

// A function can be a remote routine. Do not infer its effects from its name.
function hasCall(words: string[], start: number): boolean {
  for (let i = start; i + 1 < words.length; i++) {
    if (words[i + 1] === "(" && /^[\w`]/.test(words[i])) return true;
  }
  return false;
}

function statement(words: string[], write: Write): Intent | undefined {
  let i = 0;
  while (words[i] === "(") i++;
  if (words[i] === "with") {
    // Skip CTE definitions, not the statement they feed.
    let depth = 0;
    for (i++; i < words.length; i++) {
      if (words[i] === "(") depth++;
      if (words[i] === ")" && --depth === 0 && words[i + 1] !== "," && words[i + 1] !== "as") {
        i++;
        break;
      }
    }
  }
  while (words[i] === "(" || words[i] === "begin") i++;
  const verb = words[i++];
  let destructive = false;
  let parts = 3;
  switch (verb) {
    case "select": case "from": case "table": case "explain":
      return words.some(w => !/^['"]/.test(w) && /\$(?!\d)/.test(w)) ? uncertain : undefined;
    case "insert": case "merge":
      if (words[i] === "into") i++;
      destructive = verb === "merge" && words.some((word, j) => word === "delete" && words[j - 1] === "then");
      break;
    case "update": break;
    case "delete":
      if (words[i] === "from") i++;
      destructive = true;
      break;
    case "truncate":
      if (words[i] === "table") i++;
      destructive = true;
      break;
    case "load":
      if (words[i++] !== "data" || !/^(?:overwrite|into)$/.test(words[i])) return uncertain;
      destructive = words[i++] === "overwrite";
      break;
    case "export": {
      const uri = words.indexOf("uri", i);
      if (uri < 0 || words[uri + 1] !== "=") return uncertain;
      const bucket = /^['"](gs:\/\/[^/]+)\//.exec(words[uri + 2])?.[1];
      return write(bucket);
    }
    case "create": case "drop": case "alter": {
      destructive = verb === "drop" || (verb === "alter" && words.some((word, j) =>
        word === "drop" && /^(?:column|constraint|primary|not)$/.test(words[j + 1])));
      if (words[i] === "or" && words[i + 1] === "replace") {
        destructive = true;
        i += 2;
      }
      while (/^(?:external|snapshot|materialized|temporary|temp|search|vector|all)$/.test(words[i])) i++;
      const kind = words[i++];
      if (kind === "organization") return { risk: "deny", rule: "organization-policy", reason: "organization-wide BigQuery change" };
      if (kind === "project") parts = 1;
      else if (kind === "schema" || kind === "database") parts = 2;
      else if (kind === "index" || kind === "row") {
        i = words.indexOf("on", i) + 1;
        if (!i) return uncertain;
      } else if (kind === "table" && words[i] === "function") i++;
      else if (!/^(?:table|view|function|procedure|model|connection|reservation)$/.test(kind)) return uncertain;
      if (words[i] === "if") i += words[i + 1] === "not" ? 3 : 2;
      break;
    }
    default: return uncertain;
  }
  if (words[i] === "[") i++;
  let name = words[i++];
  if (!name || !/^[\w`$]/.test(name)) return uncertain;
  while (words[i] === "." || words[i] === ":") name += words[i++] + words[i++];
  // Skip the optional list of destination columns, not function calls in the source.
  const source = words[i] === "(" ? words.indexOf(")", i) + 1 : i;
  const append = words[0] === "insert" && /^(values|select)$/.test(words[source]) && !hasCall(words, source + 1);
  return write(name.replaceAll("`", ""), destructive, parts, append);
}

// Rank complete operations, not a union of their targets: deleting a dev
// table and updating a prod table is not a production delete.
function priority(intent: Intent): number {
  const level = decide("bq", intent, false)?.level;
  if (level === "deny") return 3;
  if (level === "ask") return 2;
  return intent.risk === "destructive" ? 1 : 0;
}

export function bq(cmd: Command): Intent | undefined {
  if (cmd.tool !== "bq") return;
  // An SQL argument may itself start with a line comment, not a CLI flag.
  const lineComment = /^--[^=\s]*\s/;
  const args = cmd.args.some(a => lineComment.test(a)) ? cmd.args.map(a => lineComment.test(a) ? ` ${a}` : a) : cmd.args;
  const cli = parseArgs(args, args.includes("query") ? flags + " -n -s" : flags);
  const [verb, ...pos] = cli.tail.length ? cli.pos.concat(cli.tail) : cli.pos;
  let project = cli.last("--project_id", "--project-id");
  cmd.targetHint = project;
  if (!verb || /^(?:ls|show|head|help|version|wait|mkdef|get-iam-policy)$/.test(verb) || cli.last("--help", "-h") === "true") return;
  const dataset = cli.last("--dataset_id");
  const write: Write = (name, destructive = false, parts = 3, appendOrCreate = false) => {
    if (!name) return uncertain;
    const target = projectOf(name, parts) ?? (dataset && parts === 3 && !name.includes(".") ? projectOf(dataset, 2) : undefined);
    const scope = target ? { targets: [target] } : cloudProject(cmd, project, cli.last("--configuration"));
    if (destructive) return { risk: "destructive", reason: "deletes or replaces BigQuery resources", ...scope };
    const intent: Intent = { risk: "change", ...scope };
    if (appendOrCreate && scope.targets?.length && /^[\w-]+$/.test(scope.targets[0]) &&
        (parts === 2 ? /^(?:[\w-]+:)?\w+$/ : /^(?:[\w-]+[:.])?\w+\.\w+$/).test(name)) {
      intent.autoEligible = true;
    }
    return intent;
  };
  const replace = /^(?:true|1)$/i.test(cli.last("--replace") ?? "");
  if (verb === "rm") return write(pos[0], true, cli.has("--dataset", "-d") ? 2 : 3);
  if (verb === "cp" || verb === "partition") {
    const overwrite = /^(?:true|1)$/i.test(cli.last("--force", "-f") ?? "") && !/^(?:true|1)$/i.test(cli.last("--append_table", "-a") ?? "");
    return write(pos.at(-1), overwrite);
  }
  if (verb === "extract") return pos[1]?.startsWith("gs://") ? write(pos[1]) : uncertain;
  if (verb === "load" || verb === "insert") {
    const append = verb === "insert" && pos.length === 1 && !!cmd.stdin && cli.only(...basic);
    return write(pos[0], replace, 3, append);
  }
  if (/^(?:mk|update|cancel|set-iam-policy|add-iam-policy-binding|remove-iam-policy-binding)$/.test(verb)) {
    if (cli.has("--transfer_config", "--transfer_run")) return uncertain;
    const create = verb === "mk" && pos.length === 1 && cli.only(...basic, "--dataset", "-d", "--table", "-t");
    return write(pos[0], false, cli.has("--dataset", "-d") ? 2 : 3, create);
  }
  if (verb !== "query") return uncertain;

  const scheduled = cli.has("--schedule", "--target_dataset", "--flagfile", "--bigqueryrc");
  if (!scheduled && !cli.has("--nodry_run") && /^(?:true|1)$/i.test(cli.last("--dry_run", "--dry-run") ?? "")) return;
  let best: Intent | undefined = scheduled ? uncertain : undefined;
  // Ranking selects the static finding; automatic approval requires every write to qualify.
  let eligible = cli.only(...basic, "--use_legacy_sql", "--nouse_legacy_sql", "--use-legacy-sql") && pos.length <= 1;
  function record(intent: Intent | undefined) {
    if (intent && !intent.autoEligible) eligible = false;
    if (intent && (!best || priority(intent) > priority(best))) best = intent;
  }
  const destination = cli.last("--destination_table", "--destination-table");
  if (destination !== undefined) record(write(destination, replace));
  const property = cli.values("--connection_property").findLast(p => p.startsWith("dataset_project_id="));
  if (property) project = property.slice(property.indexOf("=") + 1);
  const sql = !pos.length || pos[0] === "-" ? cmd.stdin : pos.join(" ");
  let parsed = false;
  for (const words of statements(sql ?? "")) {
    parsed = true;
    if (words.some(word => !/^['"]/.test(word) && /[$@?]/.test(word)) ||
        (words[0] !== "insert" && hasCall(words, 0))) eligible = false;
    if (words[0] === "set" && words[1] === "@" && words[2] === "@" && words[3] === "dataset_project_id") {
      project = /^['"]([\w.-]+)['"]$/.exec(words[5])?.[1] ?? "$";
    } else {
      record(statement(words, write));
    }
  }
  if (!parsed) record(uncertain);
  return best?.autoEligible && !eligible ? { ...best, autoEligible: false } : best;
}
