import DefaultTheme from 'vitepress/theme'
import HomePage from './HomePage.vue'
import DocImage from './DocImage.vue'
import VideoDemo from './VideoDemo.vue'
import './custom.css'

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component('HomePage', HomePage)
    app.component('DocImage', DocImage)
    app.component('VideoDemo', VideoDemo)
  }
}
