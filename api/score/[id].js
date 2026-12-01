import { adapt } from "../../lib/adapter.js";
import { handleScore } from "../../lib/handlers.js";
export default async (req, res) => {
  const id = req.query?.id ?? req.url?.split("/").pop();
  return adapt((r) => handleScore(r, id))(req, res);
};
