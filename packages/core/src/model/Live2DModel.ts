import type { ICubismModelSetting } from '@Framework/icubismmodelsetting'
import type { EventBus } from '../core/EventBus'
import type { ExpressionInfo, MotionInfo, ParameterValueRange, Viewport } from '../core/types'
import type { IRedirectPath } from '../utils/cubismSetting'
import type { BeforePhysicsHook } from './BeforePhysicsHook'
import { CubismFramework } from '@Framework/live2dcubismframework'
import { CubismMatrix44 } from '@Framework/math/cubismmatrix44'
import { CubismUserModel } from '@Framework/model/cubismusermodel'
import { sound } from '@pixi/sound'
import { initializeCubismShaders } from '../rendering/CubismShaders'
import { getMaskBufferCount } from '../rendering/maskBufferCount'
import { Config, Priority } from '../utils/config'
import { EffectController } from './EffectController'
import { ExpressionController } from './ExpressionController'
import { HitTestHelper } from './HitTestHelper'
import { MotionController } from './MotionController'
import { ParameterOverrideMap } from './ParameterOverrideMap'

/**
 * Live2D 模型包装
 * 继承 CubismUserModel，持有模型数据，委托给各 Controller
 */
export class Live2DModel extends CubismUserModel {
  private _modelSettingRef!: ICubismModelSetting
  private _ready = false
  /** 空闲动作启动中的并发保护标记，避免每帧重复发起异步请求。 */
  private _idleMotionPending = false

  /**
   * 用户通过 setParameterValueById / setParameterValueByIndex 设置的持久覆盖值。
   * 每帧 update() 末尾（loadParameters/motion/expression/effects/physics 均已执行完毕后）
   * 统一应用，确保用户设定值优先级最高且跨帧持久有效。
   */
  private _parameterOverrides = new ParameterOverrideMap()

  readonly motionCtrl: MotionController
  readonly expressionCtrl: ExpressionController
  readonly effectCtrl: EffectController
  readonly hitTestHelper: HitTestHelper

  constructor(eventBus: EventBus, private readonly beforePhysics: BeforePhysicsHook) {
    super()
    sound.disableAutoPause = true

    this.effectCtrl = new EffectController()
    this.motionCtrl = new MotionController(
      this._motionManager,
      this.effectCtrl.eyeBlinkIds,
      this.effectCtrl.lipSyncIds,
      this.loadMotion.bind(this),
      this.effectCtrl.playVoice.bind(this.effectCtrl),
    )
    this.expressionCtrl = new ExpressionController(
      this._expressionManager,
      this.loadExpression.bind(this),
    )
    this.hitTestHelper = new HitTestHelper(eventBus)

    if (Config.MOCConsistencyValidationEnable) {
      this._mocConsistency = true
    }
  }

  get modelSetting(): ICubismModelSetting {
    return this._modelSettingRef
  }

  get isReady(): boolean {
    return this._ready
  }

  setModelSetting(setting: ICubismModelSetting, homeDir: string, redirPath: IRedirectPath): void {
    this._modelSettingRef = setting
    this.motionCtrl.setContext(setting, homeDir, redirPath)
  }

  loadMocModel(buf: ArrayBuffer): void {
    this.loadModel(buf, this._mocConsistency)
    if (!this.getModel())
      throw new Error('Cubism could not load the model. Check the MOC3 format and integrity.')
  }

  loadExpressionData(name: string, buf: ArrayBuffer): void {
    this.expressionCtrl.loadExpressionData(name, buf)
  }

  loadPhysicsData(buf: ArrayBuffer): void {
    this.loadPhysics(buf, buf.byteLength)
  }

  loadPoseData(buf: ArrayBuffer): void {
    this.loadPose(buf, buf.byteLength)
  }

  loadUserDataData(buf: ArrayBuffer): void {
    this.loadUserData(buf, buf.byteLength)
  }

  loadMotionData(group: string, no: number, buf: ArrayBuffer, setting: ICubismModelSetting): void {
    this.motionCtrl.loadMotionData(group, no, buf, setting)
  }

  setupEffects(setting: ICubismModelSetting): void {
    this.effectCtrl.setupEyeBlink(setting)
    this.effectCtrl.setupBreath()
    this.effectCtrl.setupLipSyncIds(setting)
  }

  setupLayout(setting: ICubismModelSetting): void {
    const layout = new Map<string, number>()
    if (setting.getLayoutMap(layout)) {
      this.getModelMatrix().setupFromLayout(layout)
    }
  }

  finalizeMotionSetup(): void {
    this._motionManager.stopAllMotions()
    this._updating = false
    this._initialized = false
  }

  initializeRenderer(gl: WebGL2RenderingContext): void {
    const model = this.getModel()
    const maskBufferCount = getMaskBufferCount(model.getDrawableMasks(), model.getOffscreenMasks())
    this.createRenderer(gl.drawingBufferWidth, gl.drawingBufferHeight, maskBufferCount)
    this.getRenderer().startUp(gl)
    initializeCubismShaders(gl)
    this.getRenderer().setIsPremultipliedAlpha(true)
  }

  bindTexture(index: number, textureId: WebGLTexture): void {
    this.getRenderer().bindTexture(index, textureId)
  }

  override release(): void {
    this._ready = false
    this._motionManager?.stopAllMotions()
    this._expressionManager?.stopAllMotions()
    this.motionCtrl.dispose()
    this.expressionCtrl.dispose()
    this.effectCtrl.dispose()
    super.release()
  }

  setReady(value: boolean): void {
    this._ready = value
    this._initialized = value
  }

  update(deltaTime: number): void {
    if (!this._ready)
      return

    this._dragManager.update(deltaTime)
    const dragX = this._dragManager.getX()
    const dragY = this._dragManager.getY()

    this._model.loadParameters()
    const motionFinished = this.motionCtrl.update()
    if (motionFinished && !this._idleMotionPending) {
      this._idleMotionPending = true
      void this.motionCtrl.startRandomMotion(Config.MotionGroupIdle, Priority.Idle)
        .catch((error) => {
          if (this._ready)
            console.warn('[easy-live2d] Failed to start idle motion:', error)
        })
        .finally(() => {
          this._idleMotionPending = false
        })
    } else {
      this._motionManager.updateMotion(this._model, deltaTime)
    }
    this._model.saveParameters()

    // 表情更新
    this._expressionManager.updateMotion(this._model, deltaTime)

    this.effectCtrl.updateEffects(
      this._model,
      deltaTime,
      !motionFinished,
      dragX,
      dragY,
      this._lipsync,
    )

    this.beforePhysics.run(this._model, this._motionManager, deltaTime)
    // 回调可同步销毁 sprite，此时 Cubism 资源已释放。
    if (!this._ready)
      return

    if (this._pose)
      this._pose.updateParameters(this._model, deltaTime)
    if (this._physics)
      this._physics.evaluate(this._model, deltaTime)

    // 应用用户持久化参数覆盖（最高优先级，在所有系统更新之后写入）
    this._applyParameterOverrides()

    this._model.update()
  }

  draw(
    matrix: CubismMatrix44,
    frameBuffer: WebGLFramebuffer,
    targetViewport: Viewport,
    modelViewport: Viewport = targetViewport,
  ): void {
    if (!this._model || !this._ready)
      return
    matrix.multiplyByMatrix(this._modelMatrix)
    const scaleX = modelViewport.width / targetViewport.width
    const scaleY = modelViewport.height / targetViewport.height
    const translateX = (2 * (modelViewport.x + modelViewport.width / 2 - targetViewport.x) / targetViewport.width) - 1
    const translateY = (2 * (modelViewport.y + modelViewport.height / 2 - targetViewport.y) / targetViewport.height) - 1
    if (scaleX !== 1 || scaleY !== 1 || translateX !== 0 || translateY !== 0) {
      // 将模型视口映射到画布。映射矩阵先缩放后平移，并左乘到现有 MVP 上，
      // 使平移作用于 NDC 空间，避免 sprite 的 x/y 移动被宽高比缩放。
      const viewportMap = new CubismMatrix44()
      viewportMap.scale(scaleX, scaleY)
      viewportMap.translate(translateX, translateY)
      CubismMatrix44.multiply(matrix.getArray(), viewportMap.getArray(), matrix.getArray())
    }
    this.getRenderer().setMvpMatrix(matrix)
    this.getRenderer().setRenderTargetSize(targetViewport.width, targetViewport.height)
    this.getRenderer().setRenderState(frameBuffer, [targetViewport.x, targetViewport.y, targetViewport.width, targetViewport.height])
    this.getRenderer().drawModel()
  }

  hitTest(x: number, y: number): boolean {
    return this.hitTestHelper.test(
      this._modelSettingRef,
      this._opacity,
      this.isHit.bind(this),
      x,
      y,
    )
  }

  canStartDrag(x: number, y: number): boolean {
    if (!this._modelSettingRef)
      return false

    if (this._modelSettingRef.getHitAreasCount() <= 0)
      return true

    return this.hitTestHelper.hasHit(
      this._modelSettingRef,
      this._opacity,
      this.isHit.bind(this),
      x,
      y,
    )
  }

  getMotionInfos(): MotionInfo[] {
    const setting = this._modelSettingRef
    if (!setting)
      return []

    const result: MotionInfo[] = []
    const groupCount = setting.getMotionGroupCount()
    for (let i = 0; i < groupCount; i++) {
      const group = setting.getMotionGroupName(i)
      const count = setting.getMotionCount(group)
      for (let no = 0; no < count; no++) {
        result.push({ group, no, name: `${group}_${no}` })
      }
    }
    return result
  }

  getExpressionInfos(): ExpressionInfo[] {
    const setting = this._modelSettingRef
    if (!setting)
      return []

    const result: ExpressionInfo[] = []
    const count = setting.getExpressionCount()
    for (let i = 0; i < count; i++) {
      result.push({ name: setting.getExpressionName(i) })
    }
    return result
  }

  setParameterValueById(id: string, value: number, weight?: number): void {
    // 存入持久覆盖表，确保每帧 loadParameters() 后仍能重新写入
    this._parameterOverrides.setById(id, value, weight)
    if (!this._model)
      return
    const handle = CubismFramework.getIdManager().getId(id)
    this._model.setParameterValueById(handle, value, weight)
  }

  setParameterValueByIndex(index: number, value: number, weight?: number): void {
    // 存入持久覆盖表，确保每帧 loadParameters() 后仍能重新写入
    this._parameterOverrides.setByIndex(index, value, weight)
    if (!this._model)
      return
    this._model.setParameterValueByIndex(index, value, weight)
  }

  getParameterValueRangeById(id: string): ParameterValueRange | null {
    if (!this._model)
      return null
    const handle = CubismFramework.getIdManager().getId(id)
    const index = this._model.getParameterIndex(handle)
    if (index < 0 || index >= this._model.getParameterCount())
      return null
    return {
      min: this._model.getParameterMinimumValue(index),
      max: this._model.getParameterMaximumValue(index),
    }
  }

  getParameterValueRangeByIndex(index: number): ParameterValueRange | null {
    if (!this._model)
      return null
    if (index < 0 || index >= this._model.getParameterCount())
      return null
    return {
      min: this._model.getParameterMinimumValue(index),
      max: this._model.getParameterMaximumValue(index),
    }
  }

  /**
   * 将持久覆盖表中的所有参数值写入模型。
   * 在 update() 末尾、_model.update() 之前调用，保证最高优先级。
   */
  private _applyParameterOverrides(): void {
    if (!this._model)
      return
    this._parameterOverrides.applyToModel(
      this._model,
      id => CubismFramework.getIdManager().getId(id),
    )
  }
}
