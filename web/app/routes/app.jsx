import { json } from "@remix-run/cloudflare";
import { Link, Outlet, useLoaderData } from "@remix-run/react";
import { AppProvider } from "@shopify/shopify-app-remix/react";
import { NavMenu } from "@shopify/app-bridge-react";
import polarisStyles from "@shopify/polaris/build/esm/styles.css?url";
import polarisPtBR from "@shopify/polaris/locales/pt-BR.json";

import { getShopify } from "../shopify.server";

export const links = () => [{ rel: "stylesheet", href: polarisStyles }];

export const loader = async ({ request, context }) => {
  const shopify = getShopify(context.env);
  await shopify.authenticate.admin(request);
  return json({ apiKey: context.env.SHOPIFY_API_KEY || "" });
};

export default function App() {
  const { apiKey } = useLoaderData();

  return (
    <AppProvider isEmbeddedApp apiKey={apiKey} i18n={polarisPtBR}>
      {/* Polaris web components (<s-*>), logo após o app-bridge.js (ordem documentada).
          Canal "polaris-2" (Polaris 2.0, visual do admin novo; a v1 não muda sozinha para a
          v2). Só pode haver UM bundle do Polaris na página. Convive com o Polaris React das
          outras telas (Shadow DOM, sem conflito de CSS). */}
      <script src="https://cdn.shopify.com/shopifycloud/polaris-2.js" />
      <NavMenu>
        <Link to="/app" rel="home">Início</Link>
        <Link to="/app/grupos-de-produtos">Grupos de Produtos</Link>
        <Link to="/app/personalizados">Personalizados</Link>
        <Link to="/app/descontos">Descontos</Link>
        <Link to="/app/bundles">BRK Bundles</Link>
        <Link to="/app/upsell">Upsell no carrinho</Link>
        <Link to="/app/skus-sankhya">SKUs Sankhya</Link>
      </NavMenu>
      <Outlet />
    </AppProvider>
  );
}
