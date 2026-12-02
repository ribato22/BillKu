import { Home, homeProps } from "../home";

export const getStaticProps = () => homeProps("id");
export default Home;
