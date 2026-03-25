const Sequelize=require('sequelize')
const sequelize = require('../util/database');
const Product=sequelize.define('product',{
  id:{
    type:Sequelize.INTEGER,
    allowNull:false,
    primaryKey:true,
    autoIncrement:true
  },
  title:Sequelize.STRING,
  price:{
    type:Sequelize.DOUBLE,
    allowNull:false
  },
  imageUrl:{
    type:Sequelize.STRING,
    allowNull:true
  },
  description:{
    type:Sequelize.STRING,
    allowNull:false
  }
})


module.exports=Product