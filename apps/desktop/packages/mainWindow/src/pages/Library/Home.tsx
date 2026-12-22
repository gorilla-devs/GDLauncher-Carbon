import { useSurveyInvitation } from "./useSurveyInvitation"
import HomeGrid from "./HomeGrid"

const Home = () => {
  useSurveyInvitation()
  return <HomeGrid />
}

export default Home
