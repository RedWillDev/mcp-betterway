import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { login } from "./mcp/login.ts";

try {
  const {values}=parseArgs({options:{config:{type:"string",default:"config.local.json"},server:{type:"string"}}});
  if(!values.server)throw new Error("Server required");
  await login(loadConfig(values.config!),values.server,url=>console.error("Ouvrir cette adresse unique dans le navigateur local",url));
  console.error("Autorisation enregistrée.");
}catch{
  console.error("Connexion OAuth impossible. Vérifier la configuration et le fournisseur.");
  process.exitCode=1;
}
